package org.sakethmetta.cutlog

import org.junit.Assert.assertEquals
import org.junit.Test

class LessonVoiceTest {
    @Test fun japaneseRunsGoToTheJapaneseVoice() {
        assertEquals(
            listOf("Good. Now read this:" to false, "ありがとう。" to true, "It means thank you." to false),
            LessonVoice.runs("Good. Now read this: ありがとう。 It means thank you.", "ja-JP"),
        )
    }

    @Test fun kanaWithRomajiInBrackets() {
        assertEquals(
            listOf("あ" to true, "(a)" to false, "い" to true, "(i)" to false),
            LessonVoice.runs("あ (a) い (i)", "ja-JP"),
        )
    }

    @Test fun koreanSentenceStaysOneRun() {
        assertEquals(
            listOf("Say:" to false, "저는 학생이에요." to true),
            LessonVoice.runs("Say: 저는 학생이에요.", "ko-KR"),
        )
    }

    @Test fun frenchOnlyInsideGuillemets() {
        assertEquals(
            listOf("Repeat after me:" to false, "je m'appelle Saketh" to true, ". Your turn." to false),
            LessonVoice.runs("Repeat after me: « je m'appelle Saketh ». Your turn.", "fr-FR"),
        )
    }

    @Test fun noLessonTextIsAllEnglish() {
        assertEquals(listOf("Well done." to false), LessonVoice.runs("Well done.", "es-ES"))
    }
}
