// SPDX-License-Identifier: AGPL-3.0-only
package de.sparksystem.onyx

import de.sparksystem.onyx.data.PLAIN_HTTP_REFUSED
import de.sparksystem.onyx.data.PrivateNetworkOnly
import java.io.IOException
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.Proxy
import java.net.ProxySelector
import javax.net.SocketFactory
import okhttp3.Address
import okhttp3.Authenticator
import okhttp3.Call
import okhttp3.CertificatePinner
import okhttp3.Connection
import okhttp3.ConnectionSpec
import okhttp3.Dns
import okhttp3.Handshake
import okhttp3.Interceptor
import okhttp3.Protocol
import okhttp3.Request
import okhttp3.Response
import okhttp3.Route
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test

/** What happens to a request once a connection to a given address exists. */
class PlainHttpGuardTest {
    private fun route(literal: String, proxy: Proxy = Proxy.NO_PROXY): Route {
        val address = Address(
            "server.example", 80, Dns.SYSTEM, SocketFactory.getDefault(), null, null, null,
            Authenticator.NONE, null, listOf(Protocol.HTTP_1_1), listOf(ConnectionSpec.CLEARTEXT),
            ProxySelector.getDefault(),
        )
        return Route(address, proxy, InetSocketAddress(InetAddress.getByName(literal), 80))
    }

    private fun send(url: String, to: String, proxy: Proxy = Proxy.NO_PROXY): Result<Int> {
        val request = Request.Builder().url(url).build()
        val connection = object : Connection {
            override fun route() = route(to, proxy)
            override fun socket() = throw UnsupportedOperationException()
            override fun handshake(): Handshake? = null
            override fun protocol() = Protocol.HTTP_1_1
        }
        val chain = object : Interceptor.Chain {
            override fun request() = request
            override fun proceed(request: Request) = Response.Builder()
                .request(request).protocol(Protocol.HTTP_1_1).code(200).message("OK").build()
            override fun connection() = connection
            override fun call(): Call = throw UnsupportedOperationException()
            override fun connectTimeoutMillis() = 0
            override fun withConnectTimeout(timeout: Int, unit: java.util.concurrent.TimeUnit) = this
            override fun readTimeoutMillis() = 0
            override fun withReadTimeout(timeout: Int, unit: java.util.concurrent.TimeUnit) = this
            override fun writeTimeoutMillis() = 0
            override fun withWriteTimeout(timeout: Int, unit: java.util.concurrent.TimeUnit) = this
        }
        return runCatching { PrivateNetworkOnly().intercept(chain).code }
    }

    @Test
    fun `plain http to a server on the home network goes through`() {
        assertEquals(200, send("http://onyx-box:3000/v1/x", to = "192.168.1.40").getOrThrow())
    }

    @Test
    fun `plain http to a server on the internet is refused with a reason`() {
        val result = send("http://stream.example.com/v1/x", to = "93.184.216.34")
        val error = result.exceptionOrNull()
        assertTrue(error is IOException)
        assertEquals(PLAIN_HTTP_REFUSED, error?.message)
    }

    @Test
    fun `a name that points at a public address is refused whatever it looks like`() {
        // A made-up ".local" name does not make an address private.
        assertTrue(send("http://printer.local/x", to = "8.8.8.8").isFailure)
    }

    @Test
    fun `https is never held back`() {
        assertEquals(200, send("https://stream.example.com/x", to = "93.184.216.34").getOrThrow())
    }

    @Test
    fun `plain http through a proxy is refused`() {
        val proxy = Proxy(Proxy.Type.HTTP, InetSocketAddress.createUnresolved("proxy", 3128))
        try {
            send("http://192.168.1.40/x", to = "192.168.1.40", proxy = proxy).getOrThrow()
            fail("expected a refusal")
        } catch (_: IOException) {
        }
    }
}
