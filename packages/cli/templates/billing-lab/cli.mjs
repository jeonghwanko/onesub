import { spawnSync } from 'node:child_process';
import { constants, copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync,
  readdirSync, rmdirSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { once } from 'node:events';
import { check, hash, openLedger, validate } from './ledger.mjs';
import { bridge } from './bridge.mjs';
import { confirmPackage, play, remote } from './play.mjs';

const root = dirname(fileURLToPath(import.meta.url));
const env = process.env;
const port = 'tcp:38741';
const builds = join(homedir(),'.onesub','billing-lab','builds');
const help = `OneSub Android Billing Lab
  onesub qa init [directory]   Create a new mock profile
  onesub qa doctor             Validate profile and inspect tool availability
  onesub qa build [--offline]  Build a debug APK from the bundled template
  onesub qa install            Install on ANDROID_SERIAL without replacing another app
  onesub qa start [--license-tester]  Pair via USB for 55 minutes
  onesub qa report             Print a redacted JSON snapshot
Run inside the new directory. Only use test cards on a dedicated .qa package.`;

function command(binary,args,cwd,build = false) {
  const environment = { ...env };
  for (const key of Object.keys(environment)) {
    if (/^(ONESUB_|GOOGLE_APPLICATION_CREDENTIALS)/i.test(key)) delete environment[key];
  }
  const result = spawnSync(binary,args,{cwd,env:environment,encoding:'utf8',shell:false,
    stdio:build ? 'inherit' : 'pipe',timeout:build ? 900000 : 30000});
  check(result.status === 0, build ? 'Gradle build failed' : 'Check Android tools, USB authorization and ANDROID_SERIAL');
  return result.stdout?.trim();
}

function launcher() {
  check(env.GRADLE_HOME && env.JAVA_HOME && env.ANDROID_HOME,'Set JAVA_HOME, GRADLE_HOME and ANDROID_HOME');
  const jar = join(env.GRADLE_HOME,'lib','gradle-launcher-8.11.1.jar');
  check(existsSync(jar),'Use Gradle 8.11.1');
  return jar;
}

function adb(...args) {
  check(env.ANDROID_SERIAL && /^[a-zA-Z0-9.:_-]+$/.test(env.ANDROID_SERIAL),'Set ANDROID_SERIAL explicitly');
  const binary = join(env.ANDROID_HOME,'platform-tools',process.platform === 'win32' ? 'adb.exe' : 'adb');
  return command(binary,['-s',env.ANDROID_SERIAL,...args],root);
}

function build(config, fingerprint, apk, offline) {
  const jar = launcher();
  check(!existsSync(apk),'Move the previous APK before rebuilding');
  const work = mkdtempSync(join(tmpdir(),'onesub-android-'));
  try {
    cpSync(join(root,'android'),work,{recursive:true});
    command(join(env.JAVA_HOME,'bin',process.platform === 'win32' ? 'java.exe' : 'java'),
      ['-classpath',jar,'org.gradle.launcher.GradleMain','--max-workers=2',...(offline ? ['--offline'] : []),
        'assembleDebug','-PlabPackage=' + config.applicationId,'-PlabHash=' + fingerprint], work, true);
    const dir = join(work,'build','outputs','apk','debug');
    const files = readdirSync(dir).filter(f => f.endsWith('.apk'));
    check(files.length === 1,'Expected one debug APK');
    copyFileSync(join(dir,files[0]),apk,constants.COPYFILE_EXCL);
    mkdirSync(builds,{recursive:true,mode:0o700});
    writeFileSync(join(builds,fingerprint),hash(readFileSync(join(dir,files[0]))),{mode:0o600});
    console.log(apk);
  } finally { rmSync(work,{recursive:true,force:true,maxRetries:3}); }
}

async function runBridge(config,ledger,provider) {
  const {server,code} = bridge(config,ledger,provider);
  server.listen(38741,'127.0.0.1');
  await once(server,'listening');
  let mapped = false;
  try {
    adb('reverse','--no-rebind',port,port);
    mapped = true;
    console.log('One-use pairing code (5 min): ' + code);
    console.log('Keep this terminal private. Ctrl+C disconnects. Cancel any real payment method.');
    await new Promise(done => {
      const timeout = setTimeout(stop,3300000);
      function stop() {
        clearTimeout(timeout);
        process.off('SIGINT',stop);
        process.off('SIGTERM',stop);
        done();
      }
      process.once('SIGINT',stop);
      process.once('SIGTERM',stop);
    });
  } finally {
    server.close();
    server.closeAllConnections();
    if (mapped && adb('reverse','--list').split(/\r?\n/).some(row => row.endsWith(port + ' ' + port))) {
      adb('reverse','--remove',port);
    }
  }
}

export async function run(args) {
  const [action, option, extra] = args;
  if (!action || action === '--help') return console.log(help);
  check(!extra,help);
  if (action === 'init') {
    const dir = resolve(option ?? 'billing-lab');
    mkdirSync(dir,{mode:0o700});
    copyFileSync(join(root,'example.json'),join(dir,'billing-qa.json'),constants.COPYFILE_EXCL);
    writeFileSync(join(dir,'.gitignore'),'*.apk\n.env*\n*.jks\n*.keystore\n',{flag:'wx'});
    console.log('Created mock profile in ' + dir);
    return;
  }
  check(!option || (action === 'start' && option === '--license-tester') ||
    (action === 'build' && option === '--offline'),help);
  const config = validate(JSON.parse(readFileSync('billing-qa.json','utf8')));
  if (config.mode !== 'mock') confirmPackage(config,env.ONESUB_QA_PLAY_PACKAGE);
  const fingerprint = hash(JSON.stringify(config));
  const apk = resolve('billing-lab-' + fingerprint.slice(0,16) + '.apk');
  if (action === 'doctor') {
    console.log('Validated:', config.mode, config.applicationId, config.products.length, 'products');
    launcher();
    command(join(env.JAVA_HOME,'bin','java'),['-version'],root);
    check(existsSync(join(env.ANDROID_HOME,'platforms','android-36','android.jar')) &&
      existsSync(join(env.ANDROID_HOME,'build-tools','36.0.0')),'Install SDK 36 and Build Tools 36.0.0');
    if (env.ANDROID_SERIAL) check(adb('get-state') === 'device','ADB not ready');
    console.log('Android tools found. USB',env.ANDROID_SERIAL ? 'connected' : 'not checked');
    return;
  }
  if (action === 'build') return build(config,fingerprint,apk,option === '--offline');
  if (action === 'install') {
    check(existsSync(apk),'Build this profile first');
    check(hash(readFileSync(apk)) === readFileSync(join(builds,fingerprint),'utf8'),'APK changed. Build again.');
    check(!adb('shell','pm','list','packages',config.applicationId).split(/\r?\n/).includes('package:' + config.applicationId),'Package already installed');
    check(adb('install','-R','-t',apk).includes('Success'),'Installation failed');
    return;
  }
  check(['start','report'].includes(action),help);
  if (action === 'start') {
    check((config.mode === 'mock') === !option,'Only Play and server modes require --license-tester');
    check(adb('get-state') === 'device','ADB not ready');
  }
  const dir = join(homedir(),'.onesub','billing-lab',config.applicationId,config.mode);
  mkdirSync(dir,{recursive:true,mode:0o700});
  const profile = join(dir,'wallet.json');
  if (action === 'report' && config.mode !== 'server') {
    check(existsSync(profile),'Start the lab first');
    console.log(JSON.stringify(openLedger(profile,config).report(),null,2));
    return;
  }
  const lock = join(dir,'session.lock');
  mkdirSync(lock);
  try {
    const ledger = config.mode === 'server' ? null : openLedger(profile,config);
    const provider = config.mode === 'server' ? await remote(env) :
      config.mode === 'play' ? play(config,ledger,env.ONESUB_QA_PLAY_TOKEN,env.ONESUB_QA_PLAY_PACKAGE) : null;
    if (action === 'report') {
      console.log(JSON.stringify({mode:'server',wallet:await provider.wallet()},null,2));
      return;
    }
    if (config.mode === 'play') await provider.sync();
    await runBridge(config,ledger,provider);
  } finally { rmdirSync(lock); }
}
