package org.sakethmetta.cutlog

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class PhoneActionsTest {
    @Test fun calendarProviders() {
        assertEquals("google", PhoneActions.providerOf("com.google", "saketh@gmail.com"))
        assertEquals("outlook", PhoneActions.providerOf("com.microsoft.office.outlook.USER_ACCOUNT", "x@company.com"))
        assertEquals("outlook", PhoneActions.providerOf("com.android.exchange", "x@company.com"))
        assertEquals("outlook", PhoneActions.providerOf("com.example.caldav", "me@hotmail.com"))
        assertEquals("other", PhoneActions.providerOf("LOCAL", "Phone"))
    }

    /** A call or reply is only confirmed in a later turn than the one that asked. */
    @Test fun confirmNeedsALaterTurn() {
        Confirm.arm("call:5551234")
        assertFalse(Confirm.ok("call:5551234"))
        OptimusLive.turns++
        assertTrue(Confirm.ok("call:5551234"))
        assertFalse(Confirm.ok("call:999"))
        Confirm.clear("call:5551234")
        assertFalse(Confirm.ok("call:5551234"))
    }
}
