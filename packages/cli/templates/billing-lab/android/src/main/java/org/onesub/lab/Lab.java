package org.onesub.lab;

import android.app.*;
import android.os.Bundle;
import android.text.InputType;
import android.widget.*;
import com.android.billingclient.api.*;
import java.net.*;
import java.nio.charset.StandardCharsets;
import java.util.*;
import java.util.concurrent.*;
import java.util.function.Consumer;
import org.json.*;

public final class Lab extends Activity implements PurchasesUpdatedListener {
    private final ExecutorService io = Executors.newSingleThreadExecutor();
    private final Map<String, JSONObject> catalog = new LinkedHashMap<>();
    private final Map<String, Button> buttons = new HashMap<>();
    private final Set<String> inFlight = new HashSet<>();
    private BillingClient billing;
    private LinearLayout panel;
    private TextView log, wallet;
    private String session, owner;
    private boolean mock;
    private boolean purchasing;

    private TextView label(String value, int size) {
        TextView text = new TextView(this);
        text.setTextSize(size);
        text.setText(value);
        text.setPadding(8,16,8,16);
        panel.addView(text);
        return text;
    }

    private Button button(String value, Runnable action) {
        Button b = new Button(this);
        b.setText(value);
        b.setAllCaps(false);
        b.setOnClickListener(v -> action.run());
        panel.addView(b);
        return b;
    }

    private void note(String message) {
        String history = log.getText().toString();
        log.setText(message + "\n" + history.substring(0, Math.min(700, history.length())));
    }

    @Override public void onCreate(Bundle saved) {
        super.onCreate(saved);
        if (!BuildConfig.DEBUG || !getPackageName().endsWith(".qa")) { finish(); return; }
        ScrollView scroll = new ScrollView(this);
        panel = new LinearLayout(this);
        panel.setOrientation(LinearLayout.VERTICAL);
        panel.setPadding(32,96,32,96);
        scroll.addView(panel);
        setContentView(scroll);
        label("OneSub  /  Billing Lab",26);
        label(getPackageName(),14);
        log = label("Run onesub qa start on your computer.",15);
        EditText pin = new EditText(this);
        pin.setHint("USB pairing code");
        pin.setInputType(InputType.TYPE_CLASS_NUMBER | InputType.TYPE_NUMBER_VARIATION_PASSWORD);
        panel.addView(pin);
        button("Connect", () -> {
            String code = pin.getText().toString();
            pin.setText("");
            call("pair", "", code, this::connected);
        });
    }

    // Only adb reverse. Never follow a redirect with a receipt or session header.
    private void call(String action, String id, String proof, Consumer<JSONObject> done) {
        final String auth = session;
        io.execute(() -> {
            HttpURLConnection c = null;
            try {
                c = (HttpURLConnection)new URL("http://127.0.0.1:38741/qa").openConnection();
                c.setInstanceFollowRedirects(false);
                c.setConnectTimeout(4000);
                c.setReadTimeout(30000);
                c.setDoOutput(true);
                c.setRequestProperty("Content-Type","application/json");
                if (auth != null) c.setRequestProperty("Authorization","Bearer " + auth);
                byte[] body = new JSONObject().put("action",action).put("id",id)
                    .put("proof",proof).put("hash",BuildConfig.LAB_HASH).toString().getBytes(StandardCharsets.UTF_8);
                try (java.io.OutputStream out = c.getOutputStream()) { out.write(body); }
                if (c.getResponseCode() != 200) throw new java.io.IOException();
                try (Scanner in = new Scanner(c.getInputStream(),"UTF-8")) {
                    JSONObject result = new JSONObject(in.useDelimiter("\\A").next());
                    runOnUiThread(() -> {
                        if (isDestroyed()) return;
                        if (wallet != null) wallet.setText("Test wallet\n" + result.optJSONObject("wallet"));
                        note(action + " · " + result.optString("status","OK"));
                        done.accept(result);
                    });
                }
            } catch (Exception e) {
                runOnUiThread(() -> {
                    if (action.equals("buy")) inFlight.remove(proof);
                    purchasing = false;
                    note("Request failed · check session, then restore");
                });
            } finally { if (c != null) c.disconnect(); }
        });
    }

    private void connected(JSONObject data) {
        session = data.optString("session");
        owner = data.optString("owner");
        mock = "mock".equals(data.optString("mode"));
        panel.removeAllViews();
        label(mock ? "MOCK   /   No charges" : "PLAY QA   /   Test cards only",22).setTextColor(0xffffce80);
        label(getPackageName(),14);
        wallet = label("Test wallet\n" + data.optJSONObject("wallet"),18);
        JSONArray list = data.optJSONArray("products");
        for (int i=0; i<list.length(); i++) {
            JSONObject item = list.optJSONObject(i);
            String id = item.optString("id");
            catalog.put(id,item);
            if (mock) {
                button("Simulate · " + id, () -> call("buy",id,UUID.randomUUID().toString(),r -> {}));
                button("Revoke latest · " + id, () -> call("revoke",id,"",r -> {}));
            } else {
                Button b = button(id + " · unavailable", () -> {});
                b.setEnabled(false);
                buttons.put(id,b);
            }
        }
        button("Restore and sync refunds",this::restore);
        log = label("Connected",15);
        if (mock) return;
        billing = BillingClient.newBuilder(this).setListener(this).enableAutoServiceReconnection()
            .enablePendingPurchases(PendingPurchasesParams.newBuilder().enableOneTimeProducts().build()).build();
        billing.startConnection(new BillingClientStateListener() {
            public void onBillingServiceDisconnected() { runOnUiThread(() -> note("Play disconnected")); }
            public void onBillingSetupFinished(BillingResult result) {
                runOnUiThread(() -> {
                    if (result.getResponseCode()!=0) { note("Play error " + result.getResponseCode()); return; }
                    load("inapp"); load("subs"); restore();
                });
            }
        });
    }

    private void load(String type) {
        List<QueryProductDetailsParams.Product> items = new ArrayList<>();
        for (String id: catalog.keySet()) {
            boolean sub = catalog.get(id).optString("type").equals("subscription");
            if (sub == type.equals("subs")) items.add(QueryProductDetailsParams.Product.newBuilder()
                .setProductType(type).setProductId(id).build());
        }
        if (items.isEmpty()) return;
        billing.queryProductDetailsAsync(QueryProductDetailsParams.newBuilder().setProductList(items).build(),
            (r, data) -> runOnUiThread(() -> {
                note(type + " · found " + data.getProductDetailsList().size() + "/" + items.size());
                for (ProductDetails p : data.getProductDetailsList()) {
                    String id = p.getProductId();
                    if (!catalog.containsKey(id)) continue;
                    if (type.equals("subs")) {
                        if (p.getSubscriptionOfferDetails()==null) continue;
                        for (ProductDetails.SubscriptionOfferDetails o : p.getSubscriptionOfferDetails()) {
                            if (o.getOfferId()==null && o.getBasePlanId().equals(catalog.get(id).optString("basePlan"))) {
                                List<ProductDetails.PricingPhase> phases = o.getPricingPhases().getPricingPhaseList();
                                if (!phases.isEmpty()) enable(p,o.getOfferToken(),phases.get(0).getFormattedPrice());
                            }
                        }
                    } else {
                        ProductDetails.OneTimePurchaseOfferDetails o = p.getOneTimePurchaseOfferDetails();
                        if (o!=null) enable(p,o.getOfferToken(),o.getFormattedPrice());
                    }
                }
            }));
    }

    private void enable(ProductDetails p, String offer, String price) {
        Button b = buttons.get(p.getProductId());
        b.setText(p.getProductId() + " · " + price);
        b.setEnabled(true);
        b.setOnClickListener(v -> new AlertDialog.Builder(this)
            .setTitle("License tester only")
            .setMessage("Cancel in Google Play unless the intended account and a test card are shown. Real payment methods can charge you.")
            .setNegativeButton("Cancel",null)
            .setPositiveButton("Check Play sheet",(d,i) -> {
                if (purchasing) return;
                purchasing = true;
                call("ready",p.getProductId(),"",result -> {
                    if (!result.optBoolean("ready") || !hasWindowFocus()) { purchasing=false; return; }
                    BillingFlowParams.ProductDetailsParams.Builder item =
                        BillingFlowParams.ProductDetailsParams.newBuilder().setProductDetails(p);
                    if (offer!=null && !offer.isEmpty()) item.setOfferToken(offer);
                    int code = billing.launchBillingFlow(this,BillingFlowParams.newBuilder()
                        .setObfuscatedAccountId(owner).setProductDetailsParamsList(Collections.singletonList(item.build()))
                        .build()).getResponseCode();
                    if (code!=0) { purchasing=false; note("Checkout error " + code); }
                });
            }).show());
    }

    private void restore() {
        call("sync","","",r -> {});
        if (billing!=null && billing.isReady()) {
            for (String type : new String[]{"inapp","subs"}) billing.queryPurchasesAsync(
                QueryPurchasesParams.newBuilder().setProductType(type).build(), this::receive);
        }
    }

    @Override public void onPurchasesUpdated(BillingResult r, List<Purchase> list) {
        runOnUiThread(() -> purchasing=false);
        receive(r,list);
    }

    private void receive(BillingResult result, List<Purchase> list) {
        runOnUiThread(() -> {
            if (result.getResponseCode()==BillingClient.BillingResponseCode.ITEM_UNAVAILABLE) {
                note("Play 4 · Item unavailable. Check tester account, region and active products. USB installs may use the first Google account. Try Play internal testing.");
                return;
            }
            if (result.getResponseCode()!=0 || list==null) { note("Play response " + result.getResponseCode()); return; }
            for (Purchase p : list) {
                if (p.getPurchaseState()!=Purchase.PurchaseState.PURCHASED) { note("Pending · no grant"); continue; }
                if (p.getProducts().size()!=1 || p.getQuantity()!=1) continue;
                String id = p.getProducts().get(0);
                if (!catalog.containsKey(id)) continue;
                String token = p.getPurchaseToken();
                if (!inFlight.add(token)) continue;
                call("buy",id,token,reply -> {
                    if (!reply.optBoolean("recorded")) { inFlight.remove(token); return; }
                    if (catalog.get(id).optString("type").equals("consumable")) {
                        billing.consumeAsync(ConsumeParams.newBuilder().setPurchaseToken(token).build(),
                            (r,t) -> finished(token,r));
                    } else if (!p.isAcknowledged()) {
                        billing.acknowledgePurchase(AcknowledgePurchaseParams.newBuilder()
                            .setPurchaseToken(token).build(),r -> finished(token,r));
                    } else inFlight.remove(token);
                });
            }
        });
    }

    private void finished(String token, BillingResult r) {
        runOnUiThread(() -> {
            inFlight.remove(token);
            note(r.getResponseCode()==0 ? "Finalized" : "Retry restore · " + r.getResponseCode());
        });
    }

    @Override protected void onResume() {
        super.onResume();
        if (billing!=null && billing.isReady()) restore();
    }

    @Override protected void onDestroy() {
        if (billing!=null) billing.endConnection();
        io.shutdownNow();
        super.onDestroy();
    }
}
