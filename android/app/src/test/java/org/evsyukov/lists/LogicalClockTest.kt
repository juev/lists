package org.evsyukov.lists

import org.junit.Assert.assertEquals
import org.junit.Test

class LogicalClockTest {
    @Test
    fun r167SyncStampsMatchRust() {
        val clock = LogicalClock("aaaaaaaaaaaa")
        checkNotNull(javaClass.getResourceAsStream("/hlc.txt")).bufferedReader().useLines { lines ->
            lines.filterNot { it.startsWith("#") }.forEach { line ->
                val fields = line.split('|')
                when (fields[0]) {
                    "tick" -> assertEquals(line, fields[2], clock.tick(fields[1].toULong()))
                    "observe" -> clock.observe(fields[1])
                    "valid", "invalid" -> assertEquals(line, fields[0] == "valid", LogicalClock.valid(fields[1]))
                    else -> error("Unknown clock fixture: $line")
                }
            }
        }
    }
}
