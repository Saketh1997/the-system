package org.sakethmetta.cutlog;

import android.Manifest;
import android.app.Activity;
import android.app.AlertDialog;
import android.content.ComponentName;
import android.content.ContentValues;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.content.pm.ResolveInfo;
import android.net.Uri;
import android.os.Bundle;
import android.provider.MediaStore;
import android.speech.RecognitionListener;
import android.speech.RecognitionService;
import android.speech.RecognizerIntent;
import android.speech.SpeechRecognizer;
import android.text.InputType;
import android.webkit.JavascriptInterface;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.EditText;
import android.widget.Toast;

import org.json.JSONObject;

import java.io.OutputStream;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.List;

/**
 * The System (was Cut Log): a WebView around the-system server. Package id, prefs name and the CutLogAndroid bridge keep the
 * old names on purpose, so the installed app upgrades in place and keeps its token and server address. Android WebView has no Web Speech API,
 * so the page's mic button goes through the CutLogAndroid bridge to Android's recognizer.
 */
public class MainActivity extends Activity {
    private static final int REQ_MIC = 1;

    private WebView web;
    private SharedPreferences prefs;
    private SpeechRecognizer recognizer;
    private String pendingLang;          // mic start waiting for the permission answer
    private boolean errorShown;

    @Override
    protected void onCreate(Bundle state) {
        super.onCreate(state);
        prefs = getSharedPreferences("cutlog", MODE_PRIVATE);

        web = new WebView(this);
        WebSettings s = web.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);    // the APP_TOKEN lives in localStorage
        s.setMediaPlaybackRequiresUserGesture(false);
        web.addJavascriptInterface(new Bridge(), "CutLogAndroid");
        web.setWebViewClient(new WebViewClient() {
            @Override
            public boolean shouldOverrideUrlLoading(WebView v, WebResourceRequest req) {
                Uri u = req.getUrl();
                Uri base = Uri.parse(server());
                if (u.getHost() != null && u.getHost().equals(base.getHost())) return false;
                try { startActivity(new Intent(Intent.ACTION_VIEW, u)); } catch (Exception ignored) { }
                return true;
            }

            @Override
            public void onReceivedError(WebView v, WebResourceRequest req, WebResourceError err) {
                if (req.isForMainFrame() && !errorShown) {
                    errorShown = true;
                    askServer("Can't reach " + server() + " (" + err.getDescription()
                            + "). Is Tailscale on? Check the address:");
                }
            }
        });
        setContentView(web);

        if (state != null) {
            web.restoreState(state);
        } else if (server().isEmpty()) {
            askServer("The System server address:");
        } else {
            web.loadUrl(server());
        }
    }

    private String server() {
        return prefs.getString("server", BuildConfig.SERVER_URL);
    }

    private void askServer(String message) {
        EditText in = new EditText(this);
        in.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_URI);
        in.setText(server());
        in.setSelection(in.getText().length());
        new AlertDialog.Builder(this)
                .setTitle("Server")
                .setMessage(message)
                .setView(in)
                .setPositiveButton("Open", (d, w) -> {
                    String url = in.getText().toString().trim().replaceAll("/+$", "");
                    if (!url.isEmpty() && !url.contains("://")) url = "https://" + url;
                    prefs.edit().putString("server", url).apply();
                    errorShown = false;
                    web.loadUrl(url.isEmpty() ? "about:blank" : url);
                })
                .setNegativeButton("Retry", (d, w) -> { errorShown = false; web.reload(); })
                .show();
    }

    @Override
    protected void onSaveInstanceState(Bundle out) {
        super.onSaveInstanceState(out);
        web.saveState(out);
    }

    @Override
    public void onBackPressed() {
        if (web.canGoBack()) web.goBack();
        else super.onBackPressed();
    }

    @Override
    protected void onDestroy() {
        if (recognizer != null) recognizer.destroy();
        web.destroy();
        super.onDestroy();
    }

    // ---------- speech ----------

    private void emit(String type, String data) {
        web.evaluateJavascript("window.__cutlogSR&&window.__cutlogSR._ev(" + JSONObject.quote(type) + ","
                + JSONObject.quote(data == null ? "" : data) + ")", null);
    }

    /** Google's recognizer by name: if Fo Assist is the phone's assistant, its stub is the default. */
    private ComponentName pickRecognizer() {
        List<ResolveInfo> services = getPackageManager()
                .queryIntentServices(new Intent(RecognitionService.SERVICE_INTERFACE), 0);
        String[] preferred = {"com.google.android.googlequicksearchbox", "com.google.android.as", "com.google.android.tts"};
        ComponentName best = null;
        int bestRank = Integer.MAX_VALUE;
        for (ResolveInfo ri : services) {
            String pkg = ri.serviceInfo.packageName;
            if (pkg.equals(getPackageName()) || pkg.equals("org.sakethmetta.foassist")) continue;
            int rank = preferred.length;
            for (int i = 0; i < preferred.length; i++) if (pkg.equals(preferred[i])) rank = i;
            if (rank < bestRank) { bestRank = rank; best = new ComponentName(pkg, ri.serviceInfo.name); }
        }
        return best;
    }

    private void startListening(String lang) {
        if (checkSelfPermission(Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) {
            pendingLang = lang;
            requestPermissions(new String[]{Manifest.permission.RECORD_AUDIO}, REQ_MIC);
            return;
        }
        if (recognizer == null) {
            ComponentName c = pickRecognizer();
            if (c != null) recognizer = SpeechRecognizer.createSpeechRecognizer(this, c);
            else if (SpeechRecognizer.isOnDeviceRecognitionAvailable(this)) recognizer = SpeechRecognizer.createOnDeviceSpeechRecognizer(this);
            else { emit("error", "no-recognizer"); emit("end", null); toast("No speech recognizer on this phone. Use the keyboard mic."); return; }
            recognizer.setRecognitionListener(new Listener());
        } else {
            recognizer.cancel();
        }
        Intent i = new Intent(RecognizerIntent.ACTION_RECOGNIZE_SPEECH);
        i.putExtra(RecognizerIntent.EXTRA_LANGUAGE_MODEL, RecognizerIntent.LANGUAGE_MODEL_FREE_FORM);
        i.putExtra(RecognizerIntent.EXTRA_LANGUAGE, lang);
        i.putExtra(RecognizerIntent.EXTRA_PARTIAL_RESULTS, true);
        // let him pause between items ("two eggs ... and rice") without cutting off
        i.putExtra(RecognizerIntent.EXTRA_SPEECH_INPUT_COMPLETE_SILENCE_LENGTH_MILLIS, 2500L);
        i.putExtra(RecognizerIntent.EXTRA_SPEECH_INPUT_POSSIBLY_COMPLETE_SILENCE_LENGTH_MILLIS, 2500L);
        recognizer.startListening(i);
    }

    @Override
    public void onRequestPermissionsResult(int code, String[] perms, int[] results) {
        if (code != REQ_MIC || pendingLang == null) return;
        String lang = pendingLang;
        pendingLang = null;
        if (results.length > 0 && results[0] == PackageManager.PERMISSION_GRANTED) startListening(lang);
        else { emit("error", "not-allowed"); emit("end", null); }
    }

    private static String first(Bundle b) {
        ArrayList<String> r = b == null ? null : b.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION);
        return r == null || r.isEmpty() ? null : r.get(0);
    }

    private class Listener implements RecognitionListener {
        @Override public void onPartialResults(Bundle b) { String t = first(b); if (t != null && !t.isEmpty()) emit("partial", t); }
        @Override public void onResults(Bundle b) { String t = first(b); if (t != null) emit("final", t); emit("end", null); }
        @Override public void onError(int e) {
            String name;
            switch (e) {
                case SpeechRecognizer.ERROR_INSUFFICIENT_PERMISSIONS: name = "not-allowed"; break;
                case SpeechRecognizer.ERROR_NO_MATCH:
                case SpeechRecognizer.ERROR_SPEECH_TIMEOUT: name = "no-speech"; break;
                case SpeechRecognizer.ERROR_CLIENT: name = "aborted"; break;
                case SpeechRecognizer.ERROR_NETWORK:
                case SpeechRecognizer.ERROR_NETWORK_TIMEOUT: name = "network"; break;
                default: name = "code " + e;
            }
            emit("error", name);
            emit("end", null);
        }
        @Override public void onReadyForSpeech(Bundle b) { }
        @Override public void onBeginningOfSpeech() { }
        @Override public void onRmsChanged(float v) { }
        @Override public void onBufferReceived(byte[] b) { }
        @Override public void onEndOfSpeech() { }
        @Override public void onEvent(int t, Bundle b) { }
    }

    private void toast(String s) {
        Toast.makeText(this, s, Toast.LENGTH_LONG).show();
    }

    /** Called from the page. JS runs these on a binder thread; Android UI work goes to the main thread. */
    private class Bridge {
        @JavascriptInterface public void start(String lang) { runOnUiThread(() -> startListening(lang == null || lang.isEmpty() ? "en-US" : lang)); }
        @JavascriptInterface public void stop() { runOnUiThread(() -> { if (recognizer != null) recognizer.stopListening(); }); }
        /** Page settings (APP_TOKEN, language, auto send), kept in app storage instead of per-origin localStorage. */
        @JavascriptInterface public String getPref(String k) { return getSharedPreferences("web", MODE_PRIVATE).getString(k, null); }
        @JavascriptInterface public void setPref(String k, String v) { getSharedPreferences("web", MODE_PRIVATE).edit().putString(k, v).apply(); }
        @JavascriptInterface public void changeServer() { runOnUiThread(() -> askServer("The System server address:")); }

        /** Backup download: WebView can't save blob: links, so the page hands the JSON over. */
        @JavascriptInterface public void saveFile(String name, String text) {
            runOnUiThread(() -> {
                try {
                    ContentValues v = new ContentValues();
                    v.put(MediaStore.Downloads.DISPLAY_NAME, name);
                    v.put(MediaStore.Downloads.MIME_TYPE, "application/json");
                    Uri uri = getContentResolver().insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, v);
                    try (OutputStream o = getContentResolver().openOutputStream(uri)) {
                        o.write(text.getBytes(StandardCharsets.UTF_8));
                    }
                    toast("Saved to Downloads/" + name);
                } catch (Exception e) {
                    toast("Backup failed: " + e.getMessage());
                }
            });
        }
    }
}
