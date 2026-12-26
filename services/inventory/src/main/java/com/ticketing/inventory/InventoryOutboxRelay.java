package com.ticketing.inventory;

import com.fasterxml.jackson.databind.ObjectMapper;
import io.nats.client.Connection;
import io.nats.client.JetStream;
import io.nats.client.JetStreamApiException;
import io.nats.client.JetStreamManagement;
import io.nats.client.Nats;
import io.nats.client.Options;
import io.nats.client.PublishOptions;
import io.nats.client.api.PublishAck;
import io.nats.client.api.StorageType;
import io.nats.client.api.StreamConfiguration;
import io.opentelemetry.api.trace.Span;
import io.opentelemetry.api.trace.SpanContext;
import io.opentelemetry.api.trace.TraceFlags;
import io.opentelemetry.api.trace.TraceState;
import io.opentelemetry.api.trace.Tracer;
import io.opentelemetry.context.Context;
import io.opentelemetry.context.Scope;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.scheduling.annotation.Scheduled;
import org.springframework.stereotype.Component;
import org.springframework.transaction.support.TransactionTemplate;

import java.time.Duration;
import java.time.Instant;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.UUID;

/** JetStream acknowledgement is the delivery boundary; consumers deduplicate event.id. */
@Component
public class InventoryOutboxRelay {
    private static final Logger log = LoggerFactory.getLogger(InventoryOutboxRelay.class);
    private final JdbcTemplate jdbc;
    private final TransactionTemplate tx;
    private final ObjectMapper json;
    private final Tracer tracer;
    private final String natsUrl;
    private final String streamName;
    private final String subject;

    public InventoryOutboxRelay(JdbcTemplate jdbc, TransactionTemplate tx, ObjectMapper json,
                                Tracer tracer, @Value("${app.nats-url:nats://nats:4222}") String natsUrl,
                                @Value("${app.outbox-stream-name:inventory_events}") String streamName,
                                @Value("${app.outbox-subject:inventory.events.v1}") String subject) {
        this.jdbc = jdbc;
        this.tx = tx;
        this.json = json;
        this.tracer = tracer;
        this.natsUrl = natsUrl;
        this.streamName = streamName;
        this.subject = subject;
    }

    @Scheduled(fixedDelayString = "${app.outbox-poll-ms:1000}")
    public void relay() {
        if (natsUrl.isBlank()) return;
        try (Connection connection = Nats.connect(new Options.Builder()
                .server(natsUrl).connectionTimeout(Duration.ofSeconds(3))
                .noReconnect().build())) {
            JetStream jetStream = connection.jetStream();
            ensureStream(connection.jetStreamManagement());
            // Lock stays across a max-8-second network request. Process death
            // rolls it back; duplicate event ids make uncertain outcomes safe.
            tx.executeWithoutResult(status -> {
                List<OutboxRow> rows = jdbc.query("""
                        SELECT id, type, version, occurred_at, trace_id, producer, data::text, parent_span_id
                        FROM outbox_event WHERE published = false
                        ORDER BY occurred_at FOR UPDATE SKIP LOCKED LIMIT 25
                        """, (rs, n) -> new OutboxRow(UUID.fromString(rs.getString(1)), rs.getString(2),
                        rs.getInt(3), rs.getTimestamp(4).toInstant(), rs.getString(5), rs.getString(6),
                        rs.getString(7), rs.getString(8)));
                for (OutboxRow row : rows) {
                    try {
                        publish(jetStream, row);
                    } catch (InterruptedException e) {
                        Thread.currentThread().interrupt();
                        throw new IllegalStateException("outbox publication interrupted", e);
                    } catch (Exception e) {
                        // roll back row locks and published flags; a later stable
                        // event id safely resolves an uncertain broker outcome.
                        throw new IllegalStateException("outbox publication not acknowledged", e);
                    }
                }
            });
        } catch (Exception e) {
            log.warn("inventory outbox remains pending: {}", e.getClass().getSimpleName());
        }
    }

    private void ensureStream(JetStreamManagement management) throws Exception {
        try {
            management.addStream(StreamConfiguration.builder().name(streamName)
                    .subjects(subject).storageType(StorageType.File)
                    .duplicateWindow(Duration.ofMinutes(2)).build());
        } catch (JetStreamApiException e) {
            if (e.getApiErrorCode() != 10058) throw e; // stream name already in use
        }
    }

    private void publish(JetStream jetStream, OutboxRow row) throws Exception {
        try (var document = json.readTree(row.data()).traverse()) {
            @SuppressWarnings("unchecked")
            Map<String, Object> data = json.readValue(document, Map.class);
            Map<String, Object> message = new LinkedHashMap<>();
            message.put("id", row.id().toString());
            message.put("type", row.type());
            message.put("version", row.version());
            message.put("occurred_at", row.occurredAt().toString());
            message.put("trace_id", row.traceId());
            message.put("producer", row.producer());
            message.put("data", data);
            Span span = tracer.spanBuilder("inventory.outbox.publish").setSpanKind(io.opentelemetry.api.trace.SpanKind.PRODUCER)
                    .setParent(context(row)).setAttribute("messaging.message.id", row.id().toString())
                    .setAttribute("messaging.destination.name", streamName).startSpan();
            try (Scope ignored = span.makeCurrent()) {
                message.put("trace_id", span.getSpanContext().getTraceId());
                PublishAck ack = jetStream.publish(subject,
                        json.writeValueAsBytes(message), PublishOptions.builder().messageId(row.id().toString()).build());
                if (ack.hasError()) throw new IllegalStateException("JetStream rejected outbox publication");
                if (jdbc.update("UPDATE outbox_event SET published = true WHERE id = ? AND published = false", row.id()) != 1)
                    throw new IllegalStateException("outbox ownership changed during publication");
            } finally {
                span.end();
            }
        }
    }

    private static Context context(OutboxRow row) {
        String traceId = row.traceId() == null ? "" : row.traceId();
        String spanId = row.parentSpanId() == null ? "" : row.parentSpanId();
        if (!traceId.matches("[0-9a-fA-F]{32}") || !spanId.matches("[0-9a-fA-F]{16}")
                || traceId.matches("0+") || spanId.matches("0+")) return Context.root();
        return Context.root().with(Span.wrap(SpanContext.createFromRemoteParent(traceId, spanId,
                TraceFlags.getSampled(), TraceState.getDefault())));
    }

    private record OutboxRow(UUID id, String type, int version, Instant occurredAt,
                             String traceId, String producer, String data, String parentSpanId) {}
}
