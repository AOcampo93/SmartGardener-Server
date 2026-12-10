#!/bin/sh
# Makes a private certificate authority and a certificate for the MQTT broker's TLS port.
#   ./scripts/make-mqtt-certs.sh mqtt.your-domain.com      (or an IP address: ./scripts/make-mqtt-certs.sh 192.168.1.50)
# Writes certs/ca.crt, certs/ca.key, certs/mqtt.crt and certs/mqtt.key.
# Then: set MQTT_TLS_PORT=8883, MQTT_TLS_CERT=certs/mqtt.crt, MQTT_TLS_KEY=certs/mqtt.key in .env,
# and paste the contents of certs/ca.crt into the firmware's src/config/root_ca_mqtt.h.
# Keep certs/*.key private: they are in .gitignore.
set -eu

HOST="${1:?usage: $0 <hostname or IP the node uses as MQTT_HOST>}"
DIR="certs"
mkdir -p "$DIR"

case "$HOST" in
  *[!0-9.]*) SAN="DNS:$HOST" ;;
  *) SAN="IP:$HOST" ;;
esac

if [ ! -f "$DIR/ca.key" ]; then
  openssl req -x509 -newkey rsa:2048 -nodes -days 3650 \
    -keyout "$DIR/ca.key" -out "$DIR/ca.crt" -subj "/CN=SmartGardener local CA"
fi

openssl req -newkey rsa:2048 -nodes -keyout "$DIR/mqtt.key" -out "$DIR/mqtt.csr" -subj "/CN=$HOST"
printf 'subjectAltName=%s\nextendedKeyUsage=serverAuth\n' "$SAN" > "$DIR/mqtt.ext"
openssl x509 -req -in "$DIR/mqtt.csr" -CA "$DIR/ca.crt" -CAkey "$DIR/ca.key" -CAcreateserial \
  -days 825 -sha256 -extfile "$DIR/mqtt.ext" -out "$DIR/mqtt.crt"
rm -f "$DIR/mqtt.csr" "$DIR/mqtt.ext"
chmod 600 "$DIR"/*.key

echo
echo "Done. Certificate for $HOST in $DIR/mqtt.crt"
echo "Paste $DIR/ca.crt into the firmware's src/config/root_ca_mqtt.h"
