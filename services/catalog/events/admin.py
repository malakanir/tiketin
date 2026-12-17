from django.contrib import admin, messages

from .models import Artist, Event, OutboxEvent, Seat, Section, Venue


class SectionInline(admin.TabularInline):
    model = Section
    extra = 1
    fields = ("name", "mode", "capacity", "price_minor", "currency")


class SeatInline(admin.TabularInline):
    model = Seat
    extra = 0
    fields = ("label", "row", "number")


@admin.register(Artist)
class ArtistAdmin(admin.ModelAdmin):
    list_display = ("name", "slug", "created_at")
    search_fields = ("name", "slug")
    prepopulated_fields = {"slug": ("name",)}


@admin.register(Venue)
class VenueAdmin(admin.ModelAdmin):
    list_display = ("name", "city", "country")
    search_fields = ("name", "city")


@admin.register(Event)
class EventAdmin(admin.ModelAdmin):
    list_display = ("title", "artist", "venue", "starts_at", "on_sale_at", "state")
    list_filter = ("state", "venue")
    search_fields = ("title",)
    date_hierarchy = "starts_at"
    inlines = [SectionInline]
    actions = ["publish_events"]
    readonly_fields = ("created_at", "updated_at")

    @admin.action(description="Publish selected events")
    def publish_events(self, request, queryset):
        published, failed = 0, []
        for event in queryset:
            try:
                event.publish()
                published += 1
            except Exception as exc:  # InvalidTransition and constraint errors
                failed.append(f"{event.title}: {exc}")

        if published:
            self.message_user(request, f"Published {published} event(s).", messages.SUCCESS)
        for problem in failed:
            self.message_user(request, problem, messages.ERROR)


@admin.register(Section)
class SectionAdmin(admin.ModelAdmin):
    list_display = ("name", "event", "mode", "capacity", "price_minor", "currency")
    list_filter = ("mode", "currency")
    search_fields = ("name", "event__title")
    inlines = [SeatInline]


@admin.register(OutboxEvent)
class OutboxEventAdmin(admin.ModelAdmin):
    list_display = ("type", "version", "occurred_at", "published_at", "trace_id")
    list_filter = ("type", "published_at")
    readonly_fields = [f.name for f in OutboxEvent._meta.fields]

    def has_add_permission(self, request) -> bool:
        return False

    def has_change_permission(self, request, obj=None) -> bool:
        return False
