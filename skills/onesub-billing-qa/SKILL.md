---
name: onesub-billing-qa
description: Prepare a standalone OneSub Android Billing Lab profile, validate the QA catalog and guide mock or license tester checks. Use for Android payment QA, 결제 테스트 앱, sandbox wallet and refund checks.
---

# OneSub Billing Lab

Work outside the host game. Follow the Android Billing Lab guide in this OneSub revision.
When only this skill is installed, see [the public guide](https://github.com/jeonghwanko/onesub/blob/master/docs/ANDROID-BILLING-LAB.md).

1. Inspect the requested QA package and catalog. Keep real identifiers and credentials local.
   Default to mock. Never infer that a production application ID is a test target.
2. For Play users with a local service account, use `qa play --package <id> --key <path> --check`
   in a private directory. Never ask for key contents. Confirm grant amounts and consumable types.
   For mock run `npx @onesub/cli qa init lab` in a private workspace. Set a dedicated .qa ID and
   products in billing-qa.json. Run qa doctor and qa build there.
3. Confirm the intended device serial and authorization before qa install. Never uninstall
   another app or change store permissions to resolve a conflict.
4. For mock use qa start. For explicit license testing confirm a separate test app, eligible
   account and approved QA access before using qa start --license-tester. Verify
   ONESUB_QA_PLAY_PACKAGE independently against Play Console. The key-based alternative
   `qa play --license-tester` also builds and installs. For Play code 4, check account selection
   and install source before recommending any upload. Keep pairing codes
   on the PC. The operator must verify the test card and approve checkout on the device.
   Stop on real payment methods or account mismatch.
5. Compare qa report before and after restore and revocation. Distinguish simulated, Play,
   server and host-game evidence. Report untested cases. Stop the bridge and preserve the wallet.
   Never submit a release, issue a refund, enable sales or share tokens as part of this skill.
