package org.sakethmetta.cutlog.ui

import androidx.compose.animation.core.LinearEasing
import androidx.compose.animation.core.RepeatMode
import androidx.compose.animation.core.animateFloat
import androidx.compose.animation.core.infiniteRepeatable
import androidx.compose.animation.core.rememberInfiniteTransition
import androidx.compose.animation.core.tween
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxScope
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.OutlinedTextFieldDefaults
import androidx.compose.material3.Text
import androidx.compose.material3.darkColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp

/** "The System" palette: deep navy glass, electric blue edges, cyan highlights. */
object Sys {
    val void = Color(0xFF02050C)
    val glass = Color(0x8C061A33)        // panel fill, ~55% opaque
    val glassHi = Color(0xB30A2547)
    val edge = Color(0xFF00B4FF)
    val edgeDim = Color(0x6600B4FF)
    val cyan = Color(0xFF3DF2FF)
    val electric = Color(0xFF00B4FF)
    val deep = Color(0xFF0066FF)
    val text = Color(0xFFE6F7FF)
    val dim = Color(0xFF7FB8D9)
    val faint = Color(0xFF3E6A8A)
    val good = Color(0xFF3DFFB0)
    val warn = Color(0xFFFFB020)
    val bad = Color(0xFFFF4D6D)
    val track = Color(0xFF0A2340)
    val mono = FontFamily.Monospace

    val attrColor = mapOf(
        "str" to Color(0xFFFF6B5A), "dex" to Color(0xFF3DFFB0), "int" to Color(0xFF4DA8FF),
        "wis" to Color(0xFFB98CFF), "end" to Color(0xFFFFB020),
    )
}

private val scheme = darkColorScheme(
    primary = Sys.electric, onPrimary = Sys.void, secondary = Sys.cyan, onSecondary = Sys.void,
    background = Color.Transparent, onBackground = Sys.text, surface = Sys.glassHi, onSurface = Sys.text,
    surfaceVariant = Sys.glass, onSurfaceVariant = Sys.dim, outline = Sys.edgeDim, error = Sys.bad,
    surfaceContainer = Color(0xF0061226), surfaceContainerHigh = Color(0xF0081830), surfaceContainerHighest = Color(0xF00A1D3A),
    surfaceContainerLow = Color(0xF0050F20), surfaceContainerLowest = Color(0xF0030A16),
)

@Composable
fun SystemTheme(content: @Composable () -> Unit) = MaterialTheme(colorScheme = scheme, content = content)

/** Calm mode (Settings): no animation anywhere. Provided by MainActivity. */
val LocalCalm = androidx.compose.runtime.compositionLocalOf { false }

/** Grid + glow behind everything. With see-through on, a dark scrim lets the wallpaper show faintly. */
@Composable
fun Backdrop(seeThrough: Boolean, dim: Float = 0f, content: @Composable BoxScope.() -> Unit) {
    val calm = LocalCalm.current
    val pulse = if (calm) -1f else rememberInfiniteTransition(label = "scan").animateFloat(
        0f, 1f, infiniteRepeatable(tween(9000, easing = LinearEasing), RepeatMode.Restart), label = "scanY",
    ).value
    Box(Modifier.fillMaxSize().background(if (seeThrough) Color(0xC802050C) else Sys.void)) {
        Canvas(Modifier.fillMaxSize()) {
            drawRect(Brush.radialGradient(listOf(Color(0x330066FF), Color.Transparent), center = Offset(size.width * 0.5f, 0f), radius = size.maxDimension * 0.7f))
            val step = 28.dp.toPx()
            val grid = Color(0x140B6FD0)
            var x = 0f
            while (x < size.width) { drawLine(grid, Offset(x, 0f), Offset(x, size.height), 1f); x += step }
            var y = 0f
            while (y < size.height) { drawLine(grid, Offset(0f, y), Offset(size.width, y), 1f); y += step }
            // slow scanline (off in calm mode)
            val sy = size.height * pulse
            if (pulse >= 0f) drawRect(Brush.verticalGradient(listOf(Color.Transparent, Color(0x1200B4FF), Color.Transparent), startY = sy - 60f, endY = sy + 60f))
        }
        content()
        if (dim > 0f) Box(Modifier.fillMaxSize().background(Color.Black.copy(alpha = dim)))
    }
}

/** A System window: translucent glass, thin electric border, corner brackets, optional "◆ TITLE" header. */
@Composable
fun Panel(
    title: String? = null,
    modifier: Modifier = Modifier,
    trailing: (@Composable () -> Unit)? = null,
    accent: Color = Sys.edge,
    content: @Composable ColumnScope.() -> Unit,
) {
    val shape = RoundedCornerShape(4.dp)
    Column(
        modifier
            .fillMaxWidth()
            .clip(shape)
            .background(Brush.verticalGradient(listOf(Sys.glassHi, Sys.glass)))
            .border(BorderStroke(1.dp, accent.copy(alpha = 0.45f)), shape)
            .drawBehind {
                val l = 12.dp.toPx(); val w = 2.dp.toPx(); val c = accent
                fun corner(o: Offset, dx: Float, dy: Float) {
                    drawLine(c, o, Offset(o.x + dx * l, o.y), w, StrokeCap.Square)
                    drawLine(c, o, Offset(o.x, o.y + dy * l), w, StrokeCap.Square)
                }
                corner(Offset(0f, 0f), 1f, 1f); corner(Offset(size.width, 0f), -1f, 1f)
                corner(Offset(0f, size.height), 1f, -1f); corner(Offset(size.width, size.height), -1f, -1f)
            }
            .padding(14.dp),
    ) {
        if (title != null) {
            Row(verticalAlignment = Alignment.CenterVertically) {
                Text("◆", color = accent, fontSize = 10.sp)
                Spacer(Modifier.width(6.dp))
                Text(title.uppercase(), style = label, color = accent)
                Spacer(Modifier.width(8.dp))
                Box(Modifier.weight(1f).height(1.dp).background(Brush.horizontalGradient(listOf(accent.copy(alpha = 0.6f), Color.Transparent))))
                if (trailing != null) { Spacer(Modifier.width(8.dp)); trailing() }
            }
            Spacer(Modifier.height(10.dp))
        }
        content()
    }
}

val label = TextStyle(fontFamily = Sys.mono, fontSize = 11.sp, letterSpacing = 2.sp, fontWeight = FontWeight.SemiBold)
val monoNum = TextStyle(fontFamily = Sys.mono, fontWeight = FontWeight.Bold)

/** Segmented glowing bar (XP, attributes, calories). */
@Composable
fun SysBar(
    progress: Float,
    modifier: Modifier = Modifier,
    height: Dp = 8.dp,
    color: Color = Sys.electric,
    color2: Color = Sys.cyan,
    segments: Int = 0,
    band: ClosedFloatingPointRange<Float>? = null,
) {
    val p = progress.coerceIn(0f, 1f)
    Canvas(modifier.fillMaxWidth().height(height)) {
        drawRect(Sys.track)
        if (band != null) drawRect(Color(0x333DFFB0), topLeft = Offset(size.width * band.start, 0f),
            size = androidx.compose.ui.geometry.Size(size.width * (band.endInclusive - band.start), size.height))
        if (p > 0f) {
            drawRect(color.copy(alpha = 0.25f), size = androidx.compose.ui.geometry.Size(size.width * p, size.height))
            drawRect(Brush.horizontalGradient(listOf(color, color2), endX = size.width * p), size = androidx.compose.ui.geometry.Size(size.width * p, size.height))
            drawRect(Color.White.copy(alpha = 0.8f), topLeft = Offset(size.width * p - 2f, 0f), size = androidx.compose.ui.geometry.Size(2f, size.height))
        }
        if (segments > 1) for (i in 1 until segments) {
            val x = size.width * i / segments
            drawLine(Sys.void.copy(alpha = 0.8f), Offset(x, 0f), Offset(x, size.height), 2f)
        }
    }
}

@Composable
fun SysButton(text: String, modifier: Modifier = Modifier, primary: Boolean = true, enabled: Boolean = true, onClick: () -> Unit) {
    val c = if (!enabled) Sys.faint else if (primary) Sys.electric else Sys.dim
    Box(
        modifier
            .clip(RoundedCornerShape(10.dp))
            .background(if (primary && enabled) Color(0x3300B4FF) else Color.Transparent)
            .border(1.dp, c, RoundedCornerShape(10.dp))
            .clickable(enabled = enabled, onClick = onClick)
            .padding(horizontal = 14.dp, vertical = 10.dp),
        contentAlignment = Alignment.Center,
    ) { Text(text.uppercase(), style = label, color = if (primary && enabled) Sys.cyan else c) }
}

@Composable
fun SysChip(text: String, modifier: Modifier = Modifier, selected: Boolean = false, onClick: () -> Unit) {
    Box(
        modifier
            .clip(RoundedCornerShape(10.dp))
            .background(if (selected) Color(0x4400B4FF) else Color(0x22061A33))
            .border(1.dp, if (selected) Sys.cyan else Sys.edgeDim, RoundedCornerShape(10.dp))
            .clickable(onClick = onClick)
            .padding(horizontal = 10.dp, vertical = 7.dp),
    ) { Text(text, color = if (selected) Sys.cyan else Sys.text, fontSize = 13.sp) }
}

@Composable
fun SysField(
    value: String,
    onChange: (String) -> Unit,
    label: String,
    modifier: Modifier = Modifier,
    number: Boolean = false,
    password: Boolean = false,
    singleLine: Boolean = true,
) {
    OutlinedTextField(
        value = value,
        onValueChange = onChange,
        label = { Text(label, fontSize = 12.sp) },
        modifier = modifier,
        singleLine = singleLine,
        keyboardOptions = KeyboardOptions(keyboardType = when {
            password -> KeyboardType.Password
            number -> KeyboardType.Decimal
            else -> KeyboardType.Text
        }),
        visualTransformation = if (password) androidx.compose.ui.text.input.PasswordVisualTransformation() else androidx.compose.ui.text.input.VisualTransformation.None,
        textStyle = TextStyle(color = Sys.text, fontSize = 15.sp, fontFamily = if (number) Sys.mono else FontFamily.Default),
        colors = OutlinedTextFieldDefaults.colors(
            focusedBorderColor = Sys.cyan, unfocusedBorderColor = Sys.edgeDim, focusedLabelColor = Sys.cyan,
            unfocusedLabelColor = Sys.dim, cursorColor = Sys.cyan, focusedContainerColor = Color(0x33061A33),
            unfocusedContainerColor = Color(0x22061A33),
        ),
    )
}

@Composable
fun Hint(text: String, modifier: Modifier = Modifier) = Text(text, color = Sys.dim, fontSize = 13.sp, modifier = modifier)

@Composable
fun KV(k: String, v: String, color: Color = Sys.text) = Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
    Text(k, color = Sys.dim, fontSize = 13.sp)
    Text(v, color = color, style = monoNum, fontSize = 13.sp)
}

fun fmt(n: Double?): String = if (n == null) "–" else String.format(java.util.Locale.US, "%,d", Math.round(n))
fun fmt1(n: Double?): String = if (n == null) "–" else String.format(java.util.Locale.US, "%.1f", n)
