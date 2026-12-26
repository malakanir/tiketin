// Package telemetry wires low-cardinality OpenTelemetry traces and RED metrics.
package telemetry

import (
	"context"
	"errors"
	"strings"

	"go.opentelemetry.io/otel"
	"go.opentelemetry.io/otel/attribute"
	"go.opentelemetry.io/otel/exporters/otlp/otlpmetric/otlpmetrichttp"
	"go.opentelemetry.io/otel/exporters/otlp/otlptrace/otlptracehttp"
	"go.opentelemetry.io/otel/metric"
	"go.opentelemetry.io/otel/propagation"
	sdkmetric "go.opentelemetry.io/otel/sdk/metric"
	"go.opentelemetry.io/otel/sdk/resource"
	sdktrace "go.opentelemetry.io/otel/sdk/trace"
)

var requests metric.Int64Counter
var requestErrors metric.Int64Counter
var requestDuration metric.Float64Histogram

// Setup exports OTLP/HTTP to the configured collector. Empty endpoints retain
// in-process W3C IDs without requiring a collector for local unit tests.
func Setup(ctx context.Context, service, endpoint string) (shutdown func(context.Context) error, err error) {
	otel.SetTextMapPropagator(propagation.NewCompositeTextMapPropagator(
		propagation.TraceContext{}, propagation.Baggage{},
	))
	res, err := resource.Merge(resource.Default(), resource.NewSchemaless(attribute.String("service.name", service)))
	if err != nil {
		return nil, err
	}
	traceOptions := []sdktrace.TracerProviderOption{sdktrace.WithResource(res), sdktrace.WithSampler(sdktrace.AlwaysSample())}
	metricOptions := []sdkmetric.Option{sdkmetric.WithResource(res)}
	if endpoint != "" {
		traceExporter, err := otlptracehttp.New(ctx, otlptracehttp.WithEndpointURL(strings.TrimRight(endpoint, "/")+"/v1/traces"))
		if err != nil {
			return nil, err
		}
		metricExporter, err := otlpmetrichttp.New(ctx, otlpmetrichttp.WithEndpointURL(strings.TrimRight(endpoint, "/")+"/v1/metrics"))
		if err != nil {
			return nil, err
		}
		traceOptions = append(traceOptions, sdktrace.WithBatcher(traceExporter))
		metricOptions = append(metricOptions, sdkmetric.WithReader(sdkmetric.NewPeriodicReader(metricExporter)))
	} else {
		metricOptions = append(metricOptions, sdkmetric.WithReader(sdkmetric.NewManualReader()))
	}
	traceProvider := sdktrace.NewTracerProvider(traceOptions...)
	metricProvider := sdkmetric.NewMeterProvider(metricOptions...)
	otel.SetTracerProvider(traceProvider)
	otel.SetMeterProvider(metricProvider)

	meter := metricProvider.Meter("github.com/ticketing-engine/edge")
	if requests, err = meter.Int64Counter("http.server.requests", metric.WithDescription("Completed HTTP requests")); err != nil {
		return nil, err
	}
	if requestErrors, err = meter.Int64Counter("http.server.errors", metric.WithDescription("Completed HTTP responses with 5xx status")); err != nil {
		return nil, err
	}
	if requestDuration, err = meter.Float64Histogram("http.server.duration", metric.WithUnit("s"), metric.WithDescription("HTTP request duration")); err != nil {
		return nil, err
	}
	return func(ctx context.Context) error {
		return errors.Join(traceProvider.Shutdown(ctx), metricProvider.Shutdown(ctx))
	}, nil
}

// RecordRequest deliberately accepts a route template, never raw event/hold IDs.
func RecordRequest(ctx context.Context, method, route string, status int, seconds float64) {
	labels := metric.WithAttributes(attribute.String("http.request.method", method), attribute.String("http.route", route))
	if requests != nil {
		requests.Add(ctx, 1, labels)
	}
	if requestDuration != nil {
		requestDuration.Record(ctx, seconds, labels)
	}
	if status >= 500 && requestErrors != nil {
		requestErrors.Add(ctx, 1, metric.WithAttributes(attribute.String("http.request.method", method), attribute.String("http.route", route), attribute.Int("http.response.status_code", status)))
	}
}
