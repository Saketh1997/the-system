package org.sakethmetta.cutlog

import android.animation.ValueAnimator
import android.content.Context
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.Outline
import android.graphics.Paint
import android.graphics.PixelFormat
import android.graphics.drawable.GradientDrawable
import android.net.Uri
import android.provider.Settings
import android.text.TextUtils
import android.util.TypedValue
import android.view.Gravity
import android.view.View
import android.view.ViewGroup
import android.view.ViewOutlineProvider
import android.view.WindowManager
import android.widget.FrameLayout
import android.widget.ImageView
import android.widget.LinearLayout
import android.widget.TextView
import java.io.File

/**
 * Optimus's small popup: a card at the bottom of the screen, drawn over other apps, while a conversation runs
 * (listening, thinking, speaking). It needs "Display over other apps"; without it Optimus only talks.
 * Tap the face to cut a reply short, the x to end the conversation.
 * The face is the picture chosen in Settings (OptimusFace), or a plain glowing ring.
 */
class OptimusPopup(private val ctx: Context, private val onInterrupt: () -> Unit, private val onEnd: () -> Unit) {
    private val wm = ctx.getSystemService(WindowManager::class.java)
    private var root: View? = null
    private lateinit var face: ImageView
    private lateinit var ring: Ring
    private lateinit var status: TextView
    private lateinit var line: TextView
    private var pulse: ValueAnimator? = null

    fun allowed() = Settings.canDrawOverlays(ctx)

    /** Shows, updates or hides the card for the current OptimusLive state. Main thread. */
    fun update() {
        val s = OptimusLive.state
        if (!OptimusLive.inConversation || !allowed()) { hide(); return }
        if (root == null && !show()) return
        status.text = when (s) { "listening" -> "LISTENING"; "thinking" -> "THINKING"; else -> "OPTIMUS" }
        val text = when (s) {
            "speaking" -> OptimusLive.reply
            "thinking" -> OptimusLive.lastHeard
            else -> OptimusLive.heard.ifBlank { "Go ahead…" }
        }
        line.text = text
        ring.speed = when (s) { "listening" -> 900L; "thinking" -> 450L; else -> 1400L }
    }

    private fun show(): Boolean {
        val d = ctx.resources.displayMetrics.density
        fun dp(v: Int) = (v * d).toInt()
        val card = LinearLayout(ctx).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            setPadding(dp(12), dp(10), dp(8), dp(10))
            background = GradientDrawable().apply {
                setColor(0xF00A1626.toInt()); cornerRadius = dp(28).toFloat(); setStroke(dp(1), 0x6600B4FF)
            }
            elevation = dp(10).toFloat()
        }
        val faceBox = FrameLayout(ctx)
        ring = Ring(ctx)
        faceBox.addView(ring, FrameLayout.LayoutParams(dp(60), dp(60)))
        face = ImageView(ctx).apply {
            scaleType = ImageView.ScaleType.CENTER_CROP
            outlineProvider = object : ViewOutlineProvider() {
                override fun getOutline(v: View, o: Outline) { o.setOval(0, 0, v.width, v.height) }
            }
            clipToOutline = true
            OptimusFace.load(ctx)?.let { setImageBitmap(it) } ?: setImageResource(R.drawable.ic_star)
            setOnClickListener { onInterrupt() }
        }
        faceBox.addView(face, FrameLayout.LayoutParams(dp(48), dp(48), Gravity.CENTER))
        card.addView(faceBox, LinearLayout.LayoutParams(dp(60), dp(60)))
        val texts = LinearLayout(ctx).apply { orientation = LinearLayout.VERTICAL; setPadding(dp(12), 0, dp(4), 0) }
        status = TextView(ctx).apply {
            setTextColor(0xFF00B4FF.toInt()); setTextSize(TypedValue.COMPLEX_UNIT_SP, 11f); letterSpacing = 0.15f
            paint.isFakeBoldText = true
        }
        line = TextView(ctx).apply {
            setTextColor(Color.WHITE); setTextSize(TypedValue.COMPLEX_UNIT_SP, 15f)
            maxLines = 3; ellipsize = TextUtils.TruncateAt.START
        }
        texts.addView(status); texts.addView(line)
        card.addView(texts, LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f))
        val close = TextView(ctx).apply {
            text = "✕"; setTextColor(0xAAFFFFFF.toInt()); setTextSize(TypedValue.COMPLEX_UNIT_SP, 18f)
            gravity = Gravity.CENTER; setOnClickListener { onEnd() }
        }
        card.addView(close, LinearLayout.LayoutParams(dp(40), dp(40)))

        val lp = WindowManager.LayoutParams(
            WindowManager.LayoutParams.MATCH_PARENT, WindowManager.LayoutParams.WRAP_CONTENT,
            WindowManager.LayoutParams.TYPE_APPLICATION_OVERLAY,
            WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE or WindowManager.LayoutParams.FLAG_NOT_TOUCH_MODAL,
            PixelFormat.TRANSLUCENT,
        ).apply {
            gravity = Gravity.BOTTOM
            y = dp(28)
            horizontalMargin = 0.04f
            windowAnimations = android.R.style.Animation_Toast
        }
        return try {
            wm.addView(card, lp); root = card
            pulse = ValueAnimator.ofFloat(0f, 1f).apply {
                duration = 1000; repeatCount = ValueAnimator.INFINITE
                addUpdateListener { ring.tick() }
                start()
            }
            true
        } catch (e: Exception) { false }
    }

    fun hide() {
        pulse?.cancel(); pulse = null
        root?.let { runCatching { wm.removeView(it) } }
        root = null
    }

    /** A soft blue ring that breathes around the face; faster while thinking. */
    private class Ring(ctx: Context) : View(ctx) {
        var speed = 900L
        private val p = Paint(Paint.ANTI_ALIAS_FLAG).apply { style = Paint.Style.STROKE; color = 0xFF00B4FF.toInt() }
        fun tick() = invalidate()
        override fun onDraw(c: Canvas) {
            val t = (System.currentTimeMillis() % speed) / speed.toFloat()
            val r0 = width * 0.40f
            p.strokeWidth = width * 0.05f
            p.alpha = (220 * (1 - t)).toInt()
            c.drawCircle(width / 2f, height / 2f, r0 + (width * 0.08f) * t, p)
        }
    }
}

/** The popup face picture: chosen in Settings, kept as a small square PNG in the app's files. */
object OptimusFace {
    private fun file(ctx: Context) = File(ctx.filesDir, "optimus_face.png")

    fun load(ctx: Context): Bitmap? = file(ctx).takeIf { it.exists() }?.let { BitmapFactory.decodeFile(it.path) }

    fun clear(ctx: Context) { file(ctx).delete() }

    /** Crops the picture to a centred square, shrinks it to 256 px and saves it. */
    fun save(ctx: Context, uri: Uri): Boolean = runCatching {
        val src = ctx.contentResolver.openInputStream(uri)!!.use { BitmapFactory.decodeStream(it) }!!
        val side = minOf(src.width, src.height)
        val sq = Bitmap.createBitmap(src, (src.width - side) / 2, (src.height - side) / 2, side, side)
        val out = Bitmap.createScaledBitmap(sq, 256, 256, true)
        file(ctx).outputStream().use { out.compress(Bitmap.CompressFormat.PNG, 100, it) }
        true
    }.getOrDefault(false)
}
