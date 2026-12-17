# Go 1.26+ is required by the OpenTelemetry Go SDK version used here.
FROM golang:1.27-alpine AS build
WORKDIR /src
COPY go.mod go.sum ./
RUN go mod download
COPY . .
RUN CGO_ENABLED=0 go build -o /out/edge ./cmd/edge

FROM gcr.io/distroless/static-debian12
COPY --from=build /out/edge /edge
EXPOSE 8000
ENTRYPOINT ["/edge"]
