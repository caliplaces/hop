package com.onmyhop.app

import com.onmyhop.app.feature.inbox.LeavingDay
import org.junit.Assert.assertEquals
import org.junit.Test
import java.time.LocalDate

class NudgesTest {
    private val today = LocalDate.of(2026, 12, 6)

    /** The API's day in the phone's calendar: today, tomorrow, or the date itself. */
    @Test
    fun readsTheDayClipsLeave() {
        assertEquals(LeavingDay.Today, LeavingDay.of("2026-12-06", today))
        assertEquals(LeavingDay.Tomorrow, LeavingDay.of("2026-12-07", today))
        assertEquals(LeavingDay.On(LocalDate.of(2026, 12, 20)), LeavingDay.of("2026-12-20", today))
    }

    /** Clips stay until the day has ended everywhere, so a day already past here is still today. */
    @Test
    fun aDayAlreadyPastIsToday() {
        assertEquals(LeavingDay.Today, LeavingDay.of("2026-12-05", today))
    }

    /** A day it can't read is only "soon". */
    @Test
    fun anUnreadableDayIsSoon() {
        assertEquals(LeavingDay.Soon, LeavingDay.of("", today))
        assertEquals(LeavingDay.Soon, LeavingDay.of("20 December", today))
    }
}
