package com.breathbud.app.ui.theme

import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Shapes
import androidx.compose.ui.unit.dp

/** DESIGN §4: 10 input, 12 button/chart, 14 tile, 18 card, 22 ack, 999 pill. */
object BbShapes {
    val Input = RoundedCornerShape(10.dp)
    val Button = RoundedCornerShape(12.dp)
    val Chart = RoundedCornerShape(12.dp)
    val Tile = RoundedCornerShape(14.dp)
    val Card = RoundedCornerShape(18.dp)
    val Ack = RoundedCornerShape(22.dp)
    val Pill = RoundedCornerShape(999.dp)
}

val BreathBudShapes = Shapes(
    extraSmall = BbShapes.Input,
    small = BbShapes.Button,
    medium = BbShapes.Tile,
    large = BbShapes.Card,
    extraLarge = BbShapes.Ack,
)
