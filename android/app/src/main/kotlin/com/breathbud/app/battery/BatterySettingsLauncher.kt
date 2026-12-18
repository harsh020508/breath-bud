package com.breathbud.app.battery

import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.provider.Settings

/**
 * Opens the OEM battery-optimisation page when the vendor exposes one, then
 * falls back to the standard Android battery optimisation list and finally the
 * app details screen. All attempts are best-effort; some ROMs rename or remove
 * these activities between versions.
 */
object BatterySettingsLauncher {
    fun candidateIntents(context: Context): List<Intent> {
        val pkg = context.packageName
        val manufacturer = (Build.MANUFACTURER ?: "").lowercase()
        val list = mutableListOf<Intent>()

        fun component(pkgName: String, cls: String) {
            list += Intent().setComponent(ComponentName(pkgName, cls))
        }

        when {
            manufacturer.contains("xiaomi") || manufacturer.contains("redmi") || manufacturer.contains("poco") -> {
                component("com.miui.securitycenter", "com.miui.permcenter.autostart.AutoStartManagementActivity")
                component("com.miui.securitycenter", "com.miui.powerkeeper.ui.HiddenAppsConfigActivity")
            }
            manufacturer.contains("samsung") -> {
                component("com.samsung.android.lool", "com.samsung.android.sm.ui.battery.BatteryActivity")
                component("com.samsung.android.sm", "com.samsung.android.sm.ui.battery.BatteryActivity")
            }
            manufacturer.contains("oneplus") -> {
                component("com.oneplus.security", "com.oneplus.security.chainlaunch.view.ChainLaunchAppListActivity")
                component("com.oneplus.security", "com.oneplus.security.battery.BatteryActivity")
            }
            manufacturer.contains("vivo") -> {
                component("com.iqoo.secure", "com.iqoo.secure.ui.phoneoptimize.AddWhiteListActivity")
                component("com.vivo.permissionmanager", "com.vivo.permissionmanager.activity.BgStartUpManagerActivity")
            }
            manufacturer.contains("oppo") || manufacturer.contains("realme") -> {
                component("com.coloros.safecenter", "com.coloros.safecenter.permission.startup.StartupAppListActivity")
                component("com.oplus.safecenter", "com.oplus.safecenter.permission.startup.StartupAppListActivity")
            }
        }
        list += Intent(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS)
        list += Intent(
            Settings.ACTION_APPLICATION_DETAILS_SETTINGS,
            Uri.fromParts("package", pkg, null),
        )
        return list
    }

    fun open(context: Context): Boolean {
        for (intent in candidateIntents(context)) {
            val ok = runCatching {
                context.startActivity(intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
            }.isSuccess
            if (ok) return true
        }
        return false
    }
}
