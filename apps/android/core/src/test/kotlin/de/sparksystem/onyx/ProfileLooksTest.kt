// SPDX-License-Identifier: AGPL-3.0-only
package de.sparksystem.onyx

import de.sparksystem.onyx.data.Profile
import de.sparksystem.onyx.data.profileColour
import de.sparksystem.onyx.data.profileFace
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class ProfileLooksTest {
    @Test
    fun `a colour of the API is drawn as on the website`() {
        assertEquals(0xE6A85CL, profileColour("amber"))
        assertEquals(0x52B8AAL, profileColour("teal"))
    }

    @Test
    fun `a colour written out is taken as it is`() {
        assertEquals(0x112233L, profileColour("#112233"))
    }

    @Test
    fun `a colour not known is left to the accent`() {
        assertNull(profileColour(null))
        assertNull(profileColour("chartreuse"))
    }

    @Test
    fun `a profile shows the picture it chose`() {
        assertEquals("🦊", profileFace(Profile(id = "1", name = "Ada", avatar = "fox")))
    }

    @Test
    fun `without a picture it shows the first letter`() {
        assertEquals("A", profileFace(Profile(id = "1", name = "  ada")))
        assertEquals("A", profileFace(Profile(id = "1", name = "Ada", avatar = "unicorn")))
        assertEquals("?", profileFace(Profile(id = "1", name = "  ")))
    }

    @Test
    fun `a first letter that is a picture stays whole`() {
        assertEquals("👾", profileFace(Profile(id = "1", name = "👾 Gamer")))
    }
}
