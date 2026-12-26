package com.ticketing.inventory;

import org.junit.jupiter.api.Test;

import java.util.List;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertThrows;

class SeatAllocatorTest {
    @Test
    void canonicalJsonDoesNotUseASeatDelimiterOrAcceptAliasedSeats() {
        String value = SeatAllocator.jsonSeats(List.of("A-22", "A-7"));
        assertEquals("[\"A-22\",\"A-7\"]", value);
        assertEquals(List.of("A-22", "A-7"), SeatAllocator.parseSeats(value));
        assertThrows(SeatAllocator.InvalidSelection.class,
                () -> SeatAllocator.validate(true, 2, 200, List.of("A-1", "A-01")));
        assertThrows(SeatAllocator.InvalidSelection.class,
                () -> SeatAllocator.validate(false, 1, 500, List.of("A-1")));
    }

    @Test
    void sectionMustMatchTheApprovedAssignedSeatInventory() {
        assertThrows(SeatAllocator.InvalidSelection.class,
                () -> SeatAllocator.validate(true, 1, 201, List.of("A-1")));
        assertThrows(SeatAllocator.InvalidSelection.class,
                () -> SeatAllocator.validate(true, 1, 200, List.of("A-0")));
        assertThrows(SeatAllocator.InvalidSelection.class,
                () -> SeatAllocator.validate(true, 1, 200, List.of("ga-foo")));
    }
}
