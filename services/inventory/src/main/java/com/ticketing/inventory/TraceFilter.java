package com.ticketing.inventory;

import jakarta.servlet.FilterChain;
import jakarta.servlet.ServletException;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpServletResponse;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.slf4j.MDC;
import org.springframework.stereotype.Component;
import org.springframework.web.filter.OncePerRequestFilter;

import java.io.IOException;
import java.security.SecureRandom;
import java.util.HexFormat;
import java.util.regex.Pattern;

@Component
public class TraceFilter extends OncePerRequestFilter {
    private static final Logger log = LoggerFactory.getLogger(TraceFilter.class);
    private static final Pattern TRACE_ID = Pattern.compile("^[0-9a-f]{32}$");
    private static final SecureRandom RANDOM = new SecureRandom();

    @Override
    protected void doFilterInternal(HttpServletRequest request, HttpServletResponse response, FilterChain chain)
            throws ServletException, IOException {
        String traceId = parse(request.getHeader("traceparent"));
        if (traceId == null) {
            byte[] bytes = new byte[16];
            RANDOM.nextBytes(bytes);
            traceId = HexFormat.of().formatHex(bytes);
        }
        MDC.put("traceId", traceId);
        request.setAttribute("traceId", traceId);
        response.setHeader("X-Trace-Id", traceId);
        long startNanos = System.nanoTime();
        try {
            chain.doFilter(request, response);
        } finally {
            long millis = (System.nanoTime() - startNanos) / 1_000_000;
            // One line per request with the propagated trace id from MDC.
            log.info("{} {} -> {} ({} ms)", request.getMethod(), request.getRequestURI(), response.getStatus(), millis);
            MDC.remove("traceId");
        }
    }

    static String parse(String value) {
        if (value == null) return null;
        String[] parts = value.trim().split("-");
        if (parts.length != 4 || !parts[0].equals("00")) return null;
        String traceId = parts[1].toLowerCase();
        if (!TRACE_ID.matcher(traceId).matches() || traceId.equals("0".repeat(32))) return null;
        if (parts[2].length() != 16) return null;
        return traceId;
    }
}
