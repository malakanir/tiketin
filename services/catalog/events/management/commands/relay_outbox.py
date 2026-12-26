"""Publish committed catalog outbox rows to durable JetStream (ADR-0005).

By default this drains one batch, making it suitable for a scheduler. A
supervised ``--follow`` process keeps retrying and catches up after an outage.
"""

from __future__ import annotations

import time

from django.core.management.base import BaseCommand, CommandError

from events.outbox_relay import drain_pending


class Command(BaseCommand):
    help = "Relay pending catalog outbox events to NATS JetStream."

    def add_arguments(self, parser):
        parser.add_argument("--limit", type=int, default=100)
        parser.add_argument(
            "--follow",
            action="store_true",
            help="Poll continuously after each batch instead of exiting.",
        )
        parser.add_argument(
            "--poll-interval",
            type=float,
            default=1.0,
            help="Idle/failure polling interval in seconds for --follow (default: 1).",
        )

    def handle(self, *args, **options):
        if options["limit"] < 1:
            raise CommandError("--limit must be positive")
        if options["poll_interval"] < 0:
            raise CommandError("--poll-interval cannot be negative")

        try:
            while True:
                result = drain_pending(limit=options["limit"])
                if result.published_count:
                    self.stdout.write(
                        self.style.SUCCESS(f"published {result.published_count} event(s)")
                    )
                elif result.error is None:
                    self.stdout.write("outbox empty")

                if result.error is not None:
                    message = f"NATS publish failed; acknowledged rows were saved: {result.error}"
                    self.stderr.write(self.style.ERROR(message))
                    if not options["follow"]:
                        raise CommandError(message) from result.error
                elif result.published_count == options["limit"] and not options["follow"]:
                    # One invocation is one batch, including when it is full.
                    return

                if not options["follow"]:
                    return
                time.sleep(options["poll_interval"])
        except KeyboardInterrupt:
            self.stdout.write("relay stopped; unacknowledged rows remain pending")
