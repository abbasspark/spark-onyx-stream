// SPDX-License-Identifier: AGPL-3.0-only
package de.sparksystem.onyx

import de.sparksystem.onyx.data.ProfilesView
import kotlinx.serialization.json.Json
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/** The profiles as the API sends them, read the way the client reads them. */
class ProfileModelTest {
    private val json = Json {
        ignoreUnknownKeys = true
        coerceInputValues = true
        explicitNulls = false
    }

    private val body = """
        {"profiles":[
          {"id":"a","name":"Anna","color":"amber","avatar":null,"isMain":true,"isKids":false,
           "maxAge":null,"locked":true,"audioLanguage":null,"subtitleLanguage":null},
          {"id":"b","name":"Sam","color":"teal","avatar":"fox","isMain":false,"isKids":true,
           "maxAge":12,"locked":false,"audioLanguage":"de","subtitleLanguage":null}
        ],"currentId":"a","limit":5,"colors":["amber"],"avatars":["fox"]}
    """.trimIndent()

    @Test
    fun `a profile with a PIN is read as locked`() {
        val view = json.decodeFromString(ProfilesView.serializer(), body)
        assertTrue(view.profiles[0].locked)
        assertFalse(view.profiles[1].locked)
    }

    @Test
    fun `the picture and the colour come through`() {
        val sam = json.decodeFromString(ProfilesView.serializer(), body).profiles[1]
        assertEquals("fox", sam.avatar)
        assertEquals("teal", sam.color)
        assertTrue(sam.isKids)
    }
}
