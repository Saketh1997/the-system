package org.sakethmetta.cutlog

/**
 * Language lessons: a reply mixes English explanations with the lesson language. One English voice reads kana and
 * Hangul badly or not at all, and reads French as English. So during a lesson the reply is split into runs: the
 * lesson language goes to the phone's own voice for that language, the rest to his usual voice.
 *  - Japanese, Korean: runs of kana / kanji / Hangul (with their punctuation).
 *  - French, Spanish (same alphabet as English): text inside «guillemets»; the server tells Optimus to mark it so.
 */
object LessonVoice {
    private val SCRIPT = mapOf(
        "ja" to "\\u3040-\\u30FF\\u4E00-\\u9FFF\\u3005\\u30FC",
        "ko" to "\\uAC00-\\uD7AF\\u1100-\\u11FF\\u3130-\\u318F",
    )

    /** The reply as (text, inLessonLanguage) runs, in order. Runs with no letters or digits are dropped. */
    fun runs(text: String, lang: String): List<Pair<String, Boolean>> {
        val base = lang.substringBefore('-').lowercase()
        val script = SCRIPT[base]
        val re = if (script != null)
            Regex("[$script][$script\\s、。！？!?「」『』・〜~,.\\d]*")
        else Regex("«\\s*([^»]+?)\\s*»")
        val out = mutableListOf<Pair<String, Boolean>>()
        var at = 0
        for (m in re.findAll(text)) {
            if (m.range.first > at) out += text.substring(at, m.range.first) to false
            out += (if (script == null) m.groupValues[1] else m.value).trim() to true
            at = m.range.last + 1
        }
        if (at < text.length) out += text.substring(at) to false
        return out.map { (t, n) -> t.trim() to n }.filter { (t, _) -> t.any { it.isLetterOrDigit() } }
    }
}

/** Speaks a lesson reply: lesson-language runs with [native], the rest with [english]. Owns neither. */
class LessonTalker(private val english: Talker, private val native: Talker, private val lang: String) : Talker {
    private var job = 0
    override val speaking get() = english.speaking || native.speaking

    override fun speak(text: String, done: () -> Unit) {
        val me = ++job
        val parts = LessonVoice.runs(text, lang)
        fun next(i: Int) {
            if (me != job) return
            if (i >= parts.size) { done(); return }
            val (t, inLesson) = parts[i]
            (if (inLesson) native else english).speak(t) { next(i + 1) }
        }
        next(0)
    }

    override fun stop() { job++; english.stop(); native.stop() }
    override fun release() {}
}
