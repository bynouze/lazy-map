FROM eclipse-temurin:21-jre-alpine

ARG BROUTER_VERSION=1.7.9

# busybox fournit wget (TLS via ssl_client) et unzip : aucun paquet à installer
RUN wget -q -O /tmp/brouter.zip \
      "https://github.com/abrensch/brouter/releases/download/v${BROUTER_VERSION}/brouter-${BROUTER_VERSION}.zip" \
 && unzip -q /tmp/brouter.zip -d /tmp \
 && mkdir -p /brouter \
 && mv "/tmp/brouter-${BROUTER_VERSION}/brouter-${BROUTER_VERSION}-all.jar" /brouter/brouter.jar \
 && mv "/tmp/brouter-${BROUTER_VERSION}/profiles2" /brouter/profiles2 \
 && rm -rf /tmp/brouter.zip "/tmp/brouter-${BROUTER_VERSION}"

COPY entrypoint.sh /entrypoint.sh
RUN chmod +x /entrypoint.sh

EXPOSE 17777
ENTRYPOINT ["/entrypoint.sh"]
