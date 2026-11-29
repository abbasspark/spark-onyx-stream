// SPDX-License-Identifier: AGPL-3.0-only
package de.sparksystem.onyx

import de.sparksystem.onyx.data.isPrivateAddress
import java.net.InetAddress
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class PrivateNetworkTest {
    private fun private(literal: String) = isPrivateAddress(InetAddress.getByName(literal))

    @Test
    fun `home and office networks are private`() {
        assertTrue(private("192.168.1.40"))
        assertTrue(private("10.0.2.2"))
        assertTrue(private("172.16.0.5"))
        assertTrue(private("172.31.255.1"))
    }

    @Test
    fun `this device and a link-local address are private`() {
        assertTrue(private("127.0.0.1"))
        assertTrue(private("::1"))
        assertTrue(private("169.254.10.10"))
        assertTrue(private("fe80::1"))
    }

    @Test
    fun `a private overlay such as Tailscale is private`() {
        assertTrue(private("100.64.0.1"))
        assertTrue(private("100.127.255.254"))
    }

    @Test
    fun `an IPv6 unique local address is private`() {
        assertTrue(private("fd12:3456:789a::1"))
        assertTrue(private("fc00::1"))
    }

    @Test
    fun `the open internet is not private`() {
        assertFalse(private("8.8.8.8"))
        assertFalse(private("93.184.216.34"))
        assertFalse(private("2606:4700:4700::1111"))
    }

    @Test
    fun `the edges of the private ranges are not private`() {
        assertFalse(private("172.15.255.255"))
        assertFalse(private("172.32.0.1"))
        assertFalse(private("100.63.255.255"))
        assertFalse(private("100.128.0.1"))
        assertFalse(private("192.169.0.1"))
        assertFalse(private("fe00::1"))
    }
}
