package com.ticketing.inventory;

import com.sun.net.httpserver.HttpServer;
import io.micrometer.registry.otlp.OtlpMeterRegistry;
import org.junit.jupiter.api.Test;
import org.springframework.boot.autoconfigure.AutoConfigurations;
import org.springframework.boot.actuate.autoconfigure.metrics.export.otlp.OtlpMetricsExportAutoConfiguration;
import org.springframework.boot.test.context.runner.ApplicationContextRunner;

import java.net.InetAddress;
import java.net.InetSocketAddress;
import java.nio.charset.StandardCharsets;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicReference;

import static org.junit.jupiter.api.Assertions.*;

/** Loopback-only export test; no deployed collector is required or implied. */
class InventoryOtlpMetricsExportTest {
    @Test
    void bootConfigurationExportsMicrometerMetricsOverOtlpHttp() throws Exception {
        CountDownLatch exported = new CountDownLatch(1);
        AtomicReference<String> contentType = new AtomicReference<>();
        AtomicReference<byte[]> payload = new AtomicReference<>();
        HttpServer receiver = HttpServer.create(new InetSocketAddress(InetAddress.getLoopbackAddress(), 0), 0);
        receiver.createContext("/v1/metrics", exchange -> {
            contentType.set(exchange.getRequestHeaders().getFirst("Content-Type"));
            payload.set(exchange.getRequestBody().readAllBytes());
            exchange.sendResponseHeaders(200, -1);
            exchange.close();
            exported.countDown();
        });
        receiver.start();
        try {
            String endpoint = "http://127.0.0.1:" + receiver.getAddress().getPort() + "/v1/metrics";
            new ApplicationContextRunner()
                    .withConfiguration(AutoConfigurations.of(OtlpMetricsExportAutoConfiguration.class))
                    .withPropertyValues(
                            "management.otlp.metrics.export.enabled=true",
                            "management.otlp.metrics.export.url=" + endpoint,
                            "management.otlp.metrics.export.step=1h")
                    .run(context -> {
                        assertNull(context.getStartupFailure());
                        OtlpMeterRegistry registry = context.getBean(OtlpMeterRegistry.class);
                        registry.counter("http.server.requests",
                                "http.request.method", "POST",
                                "http.route", "/holds/{holdId}/confirm").increment();
                        registry.close(); // PushMeterRegistry flushes the final snapshot.
                    });
            assertTrue(exported.await(5, TimeUnit.SECONDS), "no OTLP/HTTP metrics request received");
            assertTrue(contentType.get().startsWith("application/x-protobuf"));
            String body = new String(payload.get(), StandardCharsets.UTF_8);
            assertTrue(body.contains("http.server.requests"));
            assertTrue(body.contains("http.route"));
            assertTrue(body.contains("/holds/{holdId}/confirm"));
            assertFalse(body.contains("evt-secret"));
        } finally {
            receiver.stop(0);
        }
    }
}
