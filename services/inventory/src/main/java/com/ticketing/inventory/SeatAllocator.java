package com.ticketing.inventory;

import com.fasterxml.jackson.core.JsonProcessingException;
import com.fasterxml.jackson.core.type.TypeReference;
import com.fasterxml.jackson.databind.ObjectMapper;

import org.springframework.jdbc.core.JdbcTemplate;

import java.util.ArrayList;
import java.util.HashSet;
import java.util.List;
import java.util.Set;
import java.util.TreeSet;
import java.util.UUID;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/** Allocates compact seat identifiers; the live partial unique index resolves races. */
final class SeatAllocator {
    private static final ObjectMapper JSON = new ObjectMapper();
    static final List<String> NO_SEATS = List.of();
    static final String GA_ID = "ga-";
    static final int MAX_ASSIGNED_CAPACITY = 200;
    private static final Pattern ASSIGNED_SEAT = Pattern.compile("A-(\\d{1,3})");
    private final JdbcTemplate jdbc;
    private final String eventId;
    private final String sectionId;
    private final int capacity;

    private SeatAllocator(JdbcTemplate jdbc, String eventId, String sectionId, int capacity) {
        this.jdbc = jdbc;
        this.eventId = eventId;
        this.sectionId = sectionId;
        this.capacity = capacity;
    }

    static SeatAllocator forHold(JdbcTemplate jdbc, String eventId, String sectionId, int capacity) {
        return new SeatAllocator(jdbc, eventId, sectionId, capacity);
    }

    /** Canonical request representation: whitespace or commas cannot create aliases. */
    static String jsonSeats(List<String> seats) {
        try {
            return JSON.writeValueAsString(seats == null ? NO_SEATS : seats.stream()
                    .map(seat -> seat == null ? "" : seat).sorted().toList());
        } catch (JsonProcessingException e) {
            throw new InvalidSelection();
        }
    }

    static List<String> parseSeats(String value) {
        if (value == null || value.isEmpty()) return NO_SEATS;
        try {
            // Read rows from before canonical JSON was introduced without
            // treating new opaque GA UUID values as delimiter-separated data.
            return value.startsWith("[") ? JSON.readValue(value, new TypeReference<>() {})
                    : java.util.Arrays.asList(value.split(",", -1));
        } catch (JsonProcessingException | IllegalArgumentException e) {
            return NO_SEATS;
        }
    }

    static void validate(boolean assigned, int quantity, int capacity, List<String> requested) {
        if (assigned && capacity != MAX_ASSIGNED_CAPACITY) throw new InvalidSelection();
        if (requested == null || requested.isEmpty()) return;
        if (!assigned || requested.size() != quantity) throw new InvalidSelection();
        Set<String> unique = new HashSet<>();
        for (String seatId : requested) unique.add(canonical(seatId));
        if (unique.size() != quantity) throw new InvalidSelection();
    }

    List<String> selectAssigned(int quantity, List<String> requested, boolean assigned) {
        if (!assigned) {
            if (requested != null && !requested.isEmpty()) throw new InvalidSelection();
            List<String> result = new ArrayList<>(quantity);
            for (int i = 0; i < quantity; i++) result.add(GA_ID + UUID.randomUUID());
            return result;
        }
        Set<String> selected = new TreeSet<>();
        if (requested != null && !requested.isEmpty()) {
            for (String seatId : requested) selected.add(canonical(seatId));
        } else {
            // Lock existing live rows without waiting behind another allocator.
            // A new row is protected by the partial unique live-seat constraint.
            List<String> occupied = jdbc.query("""
                    SELECT seat_id FROM seat_allocation
                    WHERE event_id = ? AND section_id = ? AND state IN ('HELD', 'SOLD')
                    ORDER BY seat_id FOR UPDATE SKIP LOCKED
                    """, (rs, n) -> rs.getString(1), eventId, sectionId);
            Set<String> unavailable = new HashSet<>(occupied);
            for (int n = 1; n <= capacity && selected.size() < quantity; n++)
                if (unavailable.add("A-" + n)) selected.add("A-" + n);
            if (selected.size() != quantity) throw new SeatGone();
        }
        return List.copyOf(selected);
    }

    List<String> persist(List<String> selected, UUID holdId) {
        for (String seatId : selected) {
            jdbc.update("INSERT INTO seat_allocation (hold_id, event_id, section_id, seat_id, state, account_id, expires_at) " +
                            "SELECT hold_id, event_id, section_id, ?, 'HELD', account_id, expires_at FROM holds WHERE hold_id = ?",
                    seatId, holdId);
        }
        return selected;
    }

    private static String canonical(String seatId) {
        if (seatId == null) throw new InvalidSelection();
        Matcher match = ASSIGNED_SEAT.matcher(seatId);
        if (!match.matches()) throw new InvalidSelection();
        int number;
        try {
            number = Integer.parseInt(match.group(1));
        } catch (NumberFormatException e) {
            throw new InvalidSelection();
        }
        if (number < 1 || number > MAX_ASSIGNED_CAPACITY || !match.group(1).equals(String.valueOf(number)))
            throw new InvalidSelection();
        return "A-" + number;
    }

    static final class SeatGone extends RuntimeException {}
    static final class InvalidSelection extends RuntimeException {}
}
