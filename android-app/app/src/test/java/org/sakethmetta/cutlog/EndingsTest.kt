package org.sakethmetta.cutlog

import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/** Which spoken turns end a conversation (OptimusService.ENDINGS), and which must still go to Optimus. */
class EndingsTest {
    private fun ends(s: String) = OptimusService.ENDINGS.matches(s)

    @Test fun endsTheConversation() {
        listOf("stop", "Stop.", "that's all", "thats it", "goodbye", "good bye Optimus", "bye", "thanks", "thank you Optimus",
            "never mind", "okay stop", "cancel", "go to sleep").forEach { assertTrue(it, ends(it)) }
    }

    @Test fun keepsRealRequests() {
        listOf("stop the timer for my workout", "thanks, also log two eggs", "I said goodbye to sugar today",
            "cancel my 6 pm reminder", "what's all I ate today", "log a banana").forEach { assertFalse(it, ends(it)) }
    }
}
