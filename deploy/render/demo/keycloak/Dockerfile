# Never push this image. The third-party outbound SCIM extension is GPL-3.0.
ARG KEYCLOAK_IMAGE=quay.io/keycloak/keycloak:26.8.2@sha256:c68e286cacd87b942ac1939a0a1481461109d6acd3a57dc496969a319a76bbf0
ARG MAVEN_IMAGE=maven:3.9.11-eclipse-temurin-21@sha256:6fdc855a6ed81d288ca7ca37ac6ff5e9308b612485c0801d70b25a858c83d237

FROM ${MAVEN_IMAGE} AS build
ARG EXTENSION_REPO=https://github.com/TerminSolutions/keycloak-scim-outbound
ARG EXTENSION_COMMIT=e7c6a33151e22c5a5bcfc277e393e69eb504e138
WORKDIR /src
RUN git init -q \
 && git remote add origin "${EXTENSION_REPO}" \
 && git fetch -q --depth 1 origin "${EXTENSION_COMMIT}" \
 && git checkout -q FETCH_HEAD \
 && test "$(git rev-parse HEAD)" = "${EXTENSION_COMMIT}"
RUN mvn -B -q -DskipTests package \
 && cp target/keycloak-scim-outbound-*.jar /keycloak-scim-outbound.jar

FROM ${KEYCLOAK_IMAGE}
COPY --from=build /keycloak-scim-outbound.jar /opt/keycloak/providers/
COPY deploy/render/demo/keycloak/realms/ /opt/keycloak/data/import/
ENV JDK_JAVA_OPTIONS=-XX:-UseBASE64Intrinsics
USER 1000
ENTRYPOINT ["/bin/sh", "-c", "export KC_HOSTNAME=\"${KC_HOSTNAME:-$RENDER_EXTERNAL_URL}\"; exec /opt/keycloak/bin/kc.sh \"$@\"", "kc"]
CMD ["start-dev", "--import-realm", \
     "--spi-events-listener--keycloak-scim-outbound--background-retries=true", \
     "--spi-events-listener--keycloak-scim-outbound--background-interval-seconds=10"]
