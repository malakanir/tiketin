# Go Fiber — scaffolding not yet created.
# Generate with: go mod init github.com/<you>/ticketing-engine/edge
FROM golang:1.23-alpine AS build
WORKDIR /src
COPY go.mod go.sum ./
RUN go mod download
COPY . .
RUN CGO_ENABLED=0 go build -o /out/edge ./cmd/edge

FROM gcr.io/distroless/static-debian12
COPY --from=build /out/edge /edge
EXPOSE 8000
ENTRYPOINT ["/edge"]
