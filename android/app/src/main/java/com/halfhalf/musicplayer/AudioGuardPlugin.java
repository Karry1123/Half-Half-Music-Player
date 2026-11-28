package com.halfhalf.musicplayer;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.media.AudioAttributes;
import android.media.AudioManager;
import android.media.AudioPlaybackConfiguration;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;
import java.util.List;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

/**
 * Audio interruptions for the WebView player: headphones unplugged, another app playing, and phone calls.
 *
 * The WebView is the only audio-focus owner (a native AudioFocusRequest in the same process would
 * fight with Chromium's own request, see commit 38d426b). Instead the plugin is a sensor: while
 * monitoring it reports which kinds of foreign players are active ("players" events, API 26+), and
 * the page decides whether that means ducking, a transient pause to resume from, or a permanent loss.
 *
 * Calls run as a dedicated "call watch": nothing polls while music plays normally. A call is noticed
 * either by the audio mode listener (Android 12+) or when the WebView reports an external pause and
 * {@link #getInterruption} finds the phone in a call. From then on the plugin watches only for the call
 * to end, emits {@code callEnded} once, and stops watching.
 */
@CapacitorPlugin(name = "AudioGuard")
public class AudioGuardPlugin extends Plugin {
    private static final long CALL_POLL_MS = 500;
    private AudioManager manager;
    private boolean registered, inCall, watchingCall, modeListening;
    private final Handler handler = new Handler(Looper.getMainLooper());
    private Object modeListener; // AudioManager.OnModeChangedListener, API 31+
    private Object playbackCallback; // AudioManager.AudioPlaybackCallback, API 26+
    private int lastMedia = -1, lastSpeech = -1;
    private final BroadcastReceiver noisy = new BroadcastReceiver() {
        @Override public void onReceive(Context context, Intent intent) {
            if (AudioManager.ACTION_AUDIO_BECOMING_NOISY.equals(intent.getAction()))
                notifyListeners("becomingNoisy", new JSObject());
        }
    };

    private static boolean isCallMode(int mode) {
        return mode == AudioManager.MODE_IN_CALL || mode == AudioManager.MODE_IN_COMMUNICATION
            || mode == AudioManager.MODE_RINGTONE || (Build.VERSION.SDK_INT >= 30 && mode == AudioManager.MODE_CALL_SCREENING);
    }

    private boolean callActive() {
        return manager != null && isCallMode(manager.getMode());
    }

    private void emit(String state) {
        JSObject data = new JSObject();
        data.put("state", state);
        notifyListeners("interruption", data);
    }

    /** Enter call mode: tell the page once, then watch for the end of the call. */
    private void callStarted() {
        if (inCall) return;
        inCall = true;
        emit("callStart");
        watchCall();
    }

    private void callEnded() {
        if (!inCall) return;
        inCall = false;
        stopWatchingCall();
        emit("callEnded");
    }

    private final Runnable pollCall = new Runnable() {
        @Override public void run() {
            if (!watchingCall) return;
            if (callActive()) handler.postDelayed(this, CALL_POLL_MS);
            else callEnded();
        }
    };

    private void watchCall() {
        if (watchingCall) return;
        watchingCall = true;
        // The mode listener (API 31+) already delivers the end of the call; older versions poll briefly.
        if (!modeListening) handler.postDelayed(pollCall, CALL_POLL_MS);
    }

    private void stopWatchingCall() {
        watchingCall = false;
        handler.removeCallbacks(pollCall);
    }

    /** Music, games and players that did not declare a usage: another media app, or a voice message. */
    private static boolean isMediaUsage(int usage) {
        return usage == AudioAttributes.USAGE_MEDIA || usage == AudioAttributes.USAGE_GAME || usage == AudioAttributes.USAGE_UNKNOWN;
    }

    /** Short spoken prompts that take transient focus: navigation, assistants, screen readers, voice chat. */
    private static boolean isSpeechUsage(int usage) {
        return usage == AudioAttributes.USAGE_ASSISTANCE_NAVIGATION_GUIDANCE || usage == AudioAttributes.USAGE_ASSISTANT
            || usage == AudioAttributes.USAGE_ASSISTANCE_ACCESSIBILITY || usage == AudioAttributes.USAGE_VOICE_COMMUNICATION;
    }

    /** Counts active players by category. Our own WebView track counts as media while it is active; the page
     *  only trusts the media count once its own element is paused. */
    private static int[] countPlayers(List<AudioPlaybackConfiguration> configs) {
        int media = 0, speech = 0;
        for (AudioPlaybackConfiguration config : configs) {
            int usage = config.getAudioAttributes().getUsage();
            if (isMediaUsage(usage)) media++;
            else if (isSpeechUsage(usage)) speech++;
        }
        return new int[] { media, speech };
    }

    private static void putPlayers(JSObject data, int[] counts) {
        data.put("media", counts[0]);
        data.put("speech", counts[1]);
    }

    private void startPlaybackCallback() {
        if (playbackCallback != null || manager == null || Build.VERSION.SDK_INT < 26) return;
        AudioManager.AudioPlaybackCallback callback = new AudioManager.AudioPlaybackCallback() {
            @Override public void onPlaybackConfigChanged(List<AudioPlaybackConfiguration> configs) {
                if (!registered) return;
                int[] counts = countPlayers(configs);
                if (counts[0] == lastMedia && counts[1] == lastSpeech) return;
                lastMedia = counts[0]; lastSpeech = counts[1];
                JSObject data = new JSObject();
                putPlayers(data, counts);
                notifyListeners("players", data);
            }
        };
        manager.registerAudioPlaybackCallback(callback, handler);
        playbackCallback = callback;
    }

    private void stopPlaybackCallback() {
        if (playbackCallback == null || manager == null) return;
        if (Build.VERSION.SDK_INT >= 26) manager.unregisterAudioPlaybackCallback((AudioManager.AudioPlaybackCallback) playbackCallback);
        playbackCallback = null;
        lastMedia = lastSpeech = -1;
    }

    private void startModeListener() {
        if (modeListening || manager == null || Build.VERSION.SDK_INT < 31) return;
        AudioManager.OnModeChangedListener listener = mode -> {
            if (!registered) return;
            if (isCallMode(mode)) callStarted(); else callEnded();
        };
        manager.addOnModeChangedListener(getContext().getMainExecutor(), listener);
        modeListener = listener;
        modeListening = true;
    }

    private void stopModeListener() {
        if (!modeListening || manager == null) return;
        if (Build.VERSION.SDK_INT >= 31) manager.removeOnModeChangedListener((AudioManager.OnModeChangedListener) modeListener);
        modeListener = null;
        modeListening = false;
    }

    @Override public void load() {
        manager = (AudioManager) getContext().getSystemService(Context.AUDIO_SERVICE);
    }

    // Bridge compatibility: WebView is the sole audio-focus owner.
    @PluginMethod public void requestFocus(PluginCall call) {
        getActivity().runOnUiThread(() -> {
            try {
                if (!registered) {
                    IntentFilter filter = new IntentFilter(AudioManager.ACTION_AUDIO_BECOMING_NOISY);
                    if (Build.VERSION.SDK_INT >= 33) getContext().registerReceiver(noisy, filter, Context.RECEIVER_EXPORTED);
                    else getContext().registerReceiver(noisy, filter);
                    registered = true;
                    startModeListener();
                    startPlaybackCallback();
                    if (callActive()) callStarted();
                }
                JSObject data = new JSObject();
                data.put("granted", true);
                call.resolve(data);
            } catch (RuntimeException e) { abandon(); call.reject("Unable to monitor audio", e); }
        });
    }

    // Called only after the main element stays paused, with preview stopped: every active media
    // player then belongs to another app. Public configurations are anonymized (no uid), so the
    // reply carries category counts and the page classifies them.
    @PluginMethod public void getInterruption(PluginCall call) {
        getActivity().runOnUiThread(() -> {
            JSObject data = new JSObject();
            try {
                if (callActive()) {
                    data.put("state", "callStart");
                    if (!inCall) { inCall = true; watchCall(); } // the page learns about the call from this reply
                } else if (manager != null && Build.VERSION.SDK_INT >= 26) {
                    putPlayers(data, countPlayers(manager.getActivePlaybackConfigurations()));
                }
                call.resolve(data);
            } catch (RuntimeException e) { call.resolve(data); }
        });
    }

    private void abandon() {
        stopWatchingCall();
        stopModeListener();
        stopPlaybackCallback();
        inCall = false;
        if (registered) {
            try { getContext().unregisterReceiver(noisy); } catch (IllegalArgumentException ignored) { }
            registered = false;
        }
    }

    @PluginMethod public void abandonFocus(PluginCall call) {
        getActivity().runOnUiThread(() -> { abandon(); call.resolve(); });
    }

    @Override protected void handleOnDestroy() { abandon(); }
}
