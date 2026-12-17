# ASP.NET Core — scaffolding not yet created.
# Generate with: dotnet new webapi -n Payments -o .
FROM mcr.microsoft.com/dotnet/sdk:8.0 AS build
WORKDIR /src
COPY *.csproj .
RUN dotnet restore
COPY . .
RUN dotnet publish -c Release -o /out

FROM mcr.microsoft.com/dotnet/aspnet:8.0
WORKDIR /app
COPY --from=build /out .
ENV ASPNETCORE_URLS=http://+:8003
EXPOSE 8003
ENTRYPOINT ["dotnet", "Payments.dll"]
