package io.github.mastrophot.iqosfree;

import android.app.PendingIntent;
import android.appwidget.AppWidgetManager;
import android.appwidget.AppWidgetProvider;
import android.content.ComponentName;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.graphics.Color;
import android.os.Build;
import android.os.SystemClock;
import android.os.VibrationEffect;
import android.os.Vibrator;
import android.widget.RemoteViews;
import android.widget.Toast;

import org.json.JSONObject;

public class IqosWidgetProvider extends AppWidgetProvider {

    public static final String PREFS_NAME = "iqosfree_widget_prefs";
    public static final String ACTION_URGE_WIN = "io.github.mastrophot.iqosfree.ACTION_URGE_WIN";
    public static final String ACTION_REFRESH = "io.github.mastrophot.iqosfree.ACTION_REFRESH";

    @Override
    public void onUpdate(Context context, AppWidgetManager appWidgetManager, int[] appWidgetIds) {
        for (int widgetId : appWidgetIds) {
            RemoteViews views = buildRemoteViews(context);
            appWidgetManager.updateAppWidget(widgetId, views);
        }
    }

    @Override
    public void onReceive(Context context, Intent intent) {
        super.onReceive(context, intent);
        if (intent == null || intent.getAction() == null) return;

        String action = intent.getAction();
        if (ACTION_URGE_WIN.equals(action)) {
            SharedPreferences prefs = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE);
            int pending = prefs.getInt("pending_urges", 0) + 1;
            int urgesToday = prefs.getInt("urges_today", 0) + 1;
            int urgesTotal = prefs.getInt("urges_total", 0) + 1;
            int health = Math.min(100, prefs.getInt("health", 100) + 4);

            prefs.edit()
                    .putInt("pending_urges", pending)
                    .putInt("urges_today", urgesToday)
                    .putInt("urges_total", urgesTotal)
                    .putInt("health", health)
                    .apply();

            triggerShortHaptic(context);
            Toast.makeText(context, "Накат відбито (+1)", Toast.LENGTH_SHORT).show();
            updateAllWidgets(context);
        } else if (ACTION_REFRESH.equals(action)) {
            updateAllWidgets(context);
        }
    }

    private void triggerShortHaptic(Context context) {
        try {
            Vibrator vibrator = (Vibrator) context.getSystemService(Context.VIBRATOR_SERVICE);
            if (vibrator != null && vibrator.hasVibrator()) {
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                    vibrator.vibrate(VibrationEffect.createOneShot(24, VibrationEffect.DEFAULT_AMPLITUDE));
                } else {
                    vibrator.vibrate(24);
                }
            }
        } catch (Exception ignored) {
        }
    }

    public static void saveSummaryFromJson(Context context, String jsonStr) {
        try {
            JSONObject obj = new JSONObject(jsonStr);
            SharedPreferences prefs = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE);
            prefs.edit()
                    .putString("phase", obj.optString("phase", "prep"))
                    .putLong("clean_origin_ts", obj.optLong("cleanOriginTs", System.currentTimeMillis()))
                    .putLong("next_window_ts", obj.optLong("nextWindowTs", 0L))
                    .putInt("stage", obj.optInt("stage", 1))
                    .putInt("health", obj.optInt("health", 100))
                    .putInt("arc_pct", obj.optInt("arcPct", 0))
                    .putInt("smoked_today", obj.optInt("smokedToday", 0))
                    .putInt("daily_limit", obj.optInt("dailyLimit", 10))
                    .putInt("urges_today", obj.optInt("urgesToday", 0))
                    .putInt("urges_total", obj.optInt("urgesTotal", 0))
                    .putString("saved_formatted", obj.optString("savedFormatted", "+0 ₴"))
                    .apply();
            updateAllWidgets(context);
        } catch (Exception ignored) {
        }
    }

    public static void updateAllWidgets(Context context) {
        AppWidgetManager manager = AppWidgetManager.getInstance(context);
        ComponentName component = new ComponentName(context, IqosWidgetProvider.class);
        int[] ids = manager.getAppWidgetIds(component);
        if (ids != null && ids.length > 0) {
            RemoteViews views = buildRemoteViews(context);
            for (int id : ids) {
                manager.updateAppWidget(id, views);
            }
        }
    }

    private static RemoteViews buildRemoteViews(Context context) {
        SharedPreferences prefs = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE);
        long now = System.currentTimeMillis();
        long elapsedRealtime = SystemClock.elapsedRealtime();

        String phase = prefs.getString("phase", "prep");
        long cleanOriginTs = prefs.getLong("clean_origin_ts", now);
        long nextWindowTs = prefs.getLong("next_window_ts", 0L);
        int stage = prefs.getInt("stage", 1);
        int health = prefs.getInt("health", 100);
        int arcPct = prefs.getInt("arc_pct", 0);
        int smokedToday = prefs.getInt("smoked_today", 0);
        int dailyLimit = prefs.getInt("daily_limit", 10);
        int urgesTotal = prefs.getInt("urges_total", 0);
        String savedFormatted = prefs.getString("saved_formatted", "+0 ₴");

        RemoteViews views = new RemoteViews(context.getPackageName(), R.layout.widget_iqosfree);

        if ("quit".equals(phase)) {
            views.setTextViewText(R.id.widget_phase_label, "IQOSFree · Повна відмова (0 стіків)");
            long cleanMs = Math.max(0L, now - cleanOriginTs);
            long days = cleanMs / 86400000L;
            long dayRemainderMs = cleanMs % 86400000L;
            long chronoBase = elapsedRealtime - dayRemainderMs;
            String fmt = days > 0 ? (days + "д %s") : "%s";

            views.setChronometerCountDown(R.id.widget_chrono, false);
            views.setChronometer(R.id.widget_chrono, chronoBase, fmt, true);
            views.setTextColor(R.id.widget_chrono, Color.parseColor("#6EE7B7"));
        } else {
            views.setTextViewText(
                    R.id.widget_phase_label,
                    "IQOSFree · Сьогодні " + smokedToday + "/" + dailyLimit + " стіків"
            );
            if (nextWindowTs > now) {
                long remMs = nextWindowTs - now;
                long chronoBase = elapsedRealtime + remMs;
                views.setChronometerCountDown(R.id.widget_chrono, true);
                views.setChronometer(R.id.widget_chrono, chronoBase, "Пауза %s", true);
                views.setTextColor(R.id.widget_chrono, Color.parseColor("#FCD34D"));
            } else {
                long cleanMs = Math.max(0L, now - cleanOriginTs);
                long days = cleanMs / 86400000L;
                long chronoBase = elapsedRealtime - (cleanMs % 86400000L);
                String fmt = days > 0 ? (days + "д %s") : "Чисто %s";
                views.setChronometerCountDown(R.id.widget_chrono, false);
                views.setChronometer(R.id.widget_chrono, chronoBase, fmt, true);
                views.setTextColor(R.id.widget_chrono, Color.parseColor("#F4F4F6"));
            }
        }

        views.setTextViewText(R.id.widget_hp_badge, "Стадія " + stage + "/5 · " + health + "%");
        views.setTextViewText(R.id.widget_stats_sub, "Відбито: " + urgesTotal + " · " + savedFormatted);
        views.setProgressBar(R.id.widget_progress_bar, 100, Math.max(0, Math.min(100, arcPct)), false);

        int flags = PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE;

        Intent sosIntent = new Intent(context, MainActivity.class);
        sosIntent.putExtra("widget_action", "sos");
        sosIntent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        PendingIntent sosPi = PendingIntent.getActivity(context, 101, sosIntent, flags);
        views.setOnClickPendingIntent(R.id.widget_btn_sos, sosPi);

        Intent winIntent = new Intent(context, IqosWidgetProvider.class);
        winIntent.setAction(ACTION_URGE_WIN);
        PendingIntent winPi = PendingIntent.getBroadcast(context, 102, winIntent, flags);
        views.setOnClickPendingIntent(R.id.widget_btn_win, winPi);

        Intent openIntent = new Intent(context, MainActivity.class);
        openIntent.putExtra("widget_action", "open");
        openIntent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        PendingIntent openPi = PendingIntent.getActivity(context, 103, openIntent, flags);
        views.setOnClickPendingIntent(R.id.widget_btn_open, openPi);
        views.setOnClickPendingIntent(R.id.widget_root, openPi);

        return views;
    }
}
