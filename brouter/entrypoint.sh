#!/bin/sh
# Démarrage de BRouter : télécharge les tuiles de données manquantes
# puis lance le serveur de routage.
set -eu

SEGMENTS_DIR=${SEGMENTS_DIR:-/segments}
PROFILES_DIR=${PROFILES_DIR:-/profiles}
TILES=${BROUTER_TILES:-E0_N45}
SEGMENTS_URL=${BROUTER_SEGMENTS_URL:-https://brouter.de/brouter/segments4}

mkdir -p "$SEGMENTS_DIR" "$PROFILES_DIR" /custom

# Copie les profils officiels de la release (et lookups.dat) dans le volume
# partagé avec le backend. Les profils générés lazy_*.brf ne sont pas touchés.
cp -f /brouter/profiles2/* "$PROFILES_DIR/"

# Télécharge les tuiles 5°x5° manquantes (E0_N45 ≈ 120 Mo : Île-de-France
# et grand quart centre-nord de la France).
for tile in $(echo "$TILES" | tr ',' ' '); do
  f="$SEGMENTS_DIR/$tile.rd5"
  if [ -f "$f" ]; then
    echo "Tuile $tile.rd5 déjà présente."
    continue
  fi
  echo "Téléchargement de $tile.rd5 ..."
  n=0
  until wget -q -O "$f.tmp" "$SEGMENTS_URL/$tile.rd5"; do
    n=$((n + 1))
    if [ "$n" -ge 5 ]; then
      echo "ERREUR : échec du téléchargement de $tile.rd5 après 5 essais." >&2
      rm -f "$f.tmp"
      exit 1
    fi
    echo "Nouvel essai ($n/5) dans 10 s ..."
    sleep 10
  done
  mv "$f.tmp" "$f"
  echo "Tuile $tile.rd5 téléchargée."
done

echo "Démarrage du serveur BRouter sur le port 17777 ..."
exec java ${JAVA_OPTS:--Xmx512m} -cp /brouter/brouter.jar btools.server.RouteServer \
  "$SEGMENTS_DIR" "$PROFILES_DIR" /custom 17777 "${BROUTER_THREADS:-2}"
