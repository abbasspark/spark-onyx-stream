// SPDX-License-Identifier: AGPL-3.0-only
package de.sparksystem.onyx.data

import okhttp3.Interceptor
import okhttp3.Response
import java.io.IOException
import java.net.InetAddress
import java.net.Proxy

/**
 * Whether an address is one on the viewer's own network: this device, a home
 * or office network (10.x, 172.16-31.x, 192.168.x, fd00::/8), a link-local
 * address, or a private overlay such as Tailscale (100.64.0.0/10). Nothing
 * on the open internet is.
 *
 * Android can only allow plain HTTP for every host or for none, not for an
 * address range, so the apps allow it at the system level and refuse it
 * here for anything that is not on the viewer's own network.
 */
fun isPrivateAddress(address: InetAddress): Boolean {
    if (address.isLoopbackAddress || address.isLinkLocalAddress || address.isSiteLocalAddress) {
        return true
    }
    val bytes = address.address
    return when (bytes.size) {
        // 100.64.0.0/10: carrier-grade NAT, which private overlays use.
        4 -> (bytes[0].toInt() and 0xFF) == 100 && (bytes[1].toInt() and 0xC0) == 0x40
        // fc00::/7: unique local addresses.
        16 -> (bytes[0].toInt() and 0xFE) == 0xFC
        else -> false
    }
}

/** What a viewer is told when a server on the internet is reached without a certificate. */
const val PLAIN_HTTP_REFUSED =
    "Plain http:// is only allowed for a server on your own network. Use an https:// address."

/**
 * Refuses plain HTTP to anything that is not on the viewer's own network.
 *
 * It is a network interceptor, so it sees the address a connection was
 * really made to (not just the name that was typed) and every redirect on
 * the way, and it guards the player and the pictures as well, which share
 * the client.
 */
class PrivateNetworkOnly : Interceptor {
    override fun intercept(chain: Interceptor.Chain): Response {
        val request = chain.request()
        if (!request.url.isHttps) {
            val route = chain.connection()?.route()
            val address = route?.socketAddress?.address
            // A request through a proxy is not known to stay on the network.
            val direct = route?.proxy?.type() == Proxy.Type.DIRECT
            if (address == null || !direct || !isPrivateAddress(address)) {
                throw IOException(PLAIN_HTTP_REFUSED)
            }
        }
        return chain.proceed(request)
    }
}
