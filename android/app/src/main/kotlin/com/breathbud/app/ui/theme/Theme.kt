package com.breathbud.app.ui.theme

import android.provider.Settings
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.darkColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.SideEffect
import androidx.compose.runtime.remember
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalView
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat

private val BreathBudScheme = darkColorScheme(
    primary = Bb.Accent,
    onPrimary = Bb.OnAccent,
    primaryContainer = Bb.AccentContainer,
    onPrimaryContainer = Bb.Accent,
    secondary = Bb.SignalGreen,
    onSecondary = Bb.OnAccent,
    tertiary = Bb.SignalAmber,
    onTertiary = Bb.OnAccent,
    background = Bb.Bg,
    onBackground = Bb.Text,
    surface = Bb.Surface,
    onSurface = Bb.Text,
    surfaceVariant = Bb.SurfaceRaised,
    onSurfaceVariant = Bb.Muted,
    outline = Bb.Line,
    outlineVariant = Bb.Line,
    error = Bb.SignalRed,
    onError = Bb.OnRed,
    errorContainer = Bb.SignalRedDim,
    onErrorContainer = Bb.AckText,
)

/** `Settings.Global.ANIMATOR_DURATION_SCALE == 0` means the user asked for no motion. */
data class MotionPrefs(val reduceMotion: Boolean)

val LocalReduceMotion = staticCompositionLocalOf { false }

@Composable
fun BreathBudTheme(content: @Composable () -> Unit) {
    val context = LocalContext.current
    val reduceMotion = remember(context) {
        val scale = runCatching {
            Settings.Global.getFloat(context.contentResolver, Settings.Global.ANIMATOR_DURATION_SCALE, 1f)
        }.getOrDefault(1f)
        scale == 0f
    }
    // The theme is night-only regardless of the system setting: a bedside device
    // must not flash white at 3 a.m.
    MaterialTheme(
        colorScheme = BreathBudScheme,
        typography = BreathBudTypography,
        shapes = BreathBudShapes,
    ) {
        CompositionLocalProvider(LocalReduceMotion provides reduceMotion, content = content)
    }
}

/** Hides the system bars on the active night clock without flashing bright chrome. */
@Composable
fun ImmersiveNight(immersive: Boolean = false) {
    val view = LocalView.current
    val context = LocalContext.current
    SideEffect {
        val window = (context as? android.app.Activity)?.window ?: return@SideEffect
        val controller = WindowCompat.getInsetsController(window, view)
        controller.isAppearanceLightStatusBars = false
        controller.isAppearanceLightNavigationBars = false
        controller.systemBarsBehavior =
            WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE
        if (immersive) {
            controller.hide(WindowInsetsCompat.Type.systemBars())
        } else {
            controller.show(WindowInsetsCompat.Type.systemBars())
        }
    }
}
