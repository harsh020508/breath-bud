package com.breathbud.app.ui.theme

import androidx.compose.ui.graphics.Color

/**
 * Tokens from `.stitch/DESIGN.md` §2/§10. There is exactly one decorative accent
 * (cyan); red, green and amber are status colours and are never used for chrome.
 */
object Bb {
    val Bg = Color(0xFF000000)
    val Surface = Color(0xFF0A0A0B)
    val SurfaceRaised = Color(0xFF101013)
    val Line = Color(0xFF1D1D22)
    val Text = Color(0xFFECECEF)
    val Muted = Color(0xFF8B8B94)

    val Accent = Color(0xFF22D3EE)
    val OnAccent = Color(0xFF001B1F)
    val AccentContainer = Color(0xFF0B2A30)

    val SignalRed = Color(0xFFFF3524)
    val SignalRedDim = Color(0xFF6B0D07)
    val OnRed = Color(0xFF1A0400)

    val SignalGreen = Color(0xFF4ADE80)
    val SignalAmber = Color(0xFFFBBF24)

    // The ack button is its own quiet material, per DESIGN §5.
    val AckFill = Color(0xFF14090A)
    val AckBorder = Color(0xFF3A1113)
    val AckText = Color(0xFFFFB9B3)

    val Input = Color(0xFF050506)
    val ToggleTrack = Color(0xFF232329)
    val ToggleThumb = Color(0xFF6B6B75)
}
