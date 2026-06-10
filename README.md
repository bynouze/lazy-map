# 🚲 Lazy Map

Calculateur d'itinéraires vélo auto-hébergé, avec un twist : **il préfère les
longues descentes douces aux descentes raides suivies de plat**.

L'idée : à dénivelé égal, une route qui descend doucement mais longtemps
(−2 à −4 %) se roule vite et sans effort du début à la fin, alors qu'une
descente raide se termine en freinage… suivie de plat où il faut pédaler.
Lazy Map intègre cette préférence dans le calcul d'itinéraire, avec un
curseur « paresse » pour en doser l'intensité.

## Fonctionnalités

- 🔍 **Adresses et lieux avec autocomplétion** pour toute la France
  (géocodage Géoplateforme IGN — successeur de l'API Adresse — gratuit et
  sans clé API : adresses, gares, monuments, châteaux…) ;
- 🗺️ **Visualisation sur carte** (OpenStreetMap / CyclOSM) avec marqueurs
  déplaçables et clic sur la carte pour placer départ/arrivée ;
- 📈 **Profil altimétrique** interactif (survol synchronisé avec la carte) ;
- 🦥 **Curseur « paresse »** de 0 (calcul classique) à 100 (fuir au maximum
  montées et descentes raides) ;
- ⚖️ **Mode comparaison** : affiche côte à côte l'itinéraire paresseux et
  l'itinéraire classique (distance, D+, D−, temps, énergie) ;
- 🚴 **3 types de vélo** : route, VTC/ville, gravel ;
- ⬇️ **Export GPX** avec altitudes, prêt pour GPS et compteurs ;
- 🐳 **Tout en Docker**, HTTPS automatique via Caddy/Let's Encrypt.

Exemple réel (Saint-Rémy-lès-Chevreuse → Versailles, VTC) : l'itinéraire
classique fait 15,6 km avec 204 m de D+ ; en paresse forte, Lazy Map propose
20,6 km mais seulement 124 m de D+, en contournant les raidillons de la
vallée de Chevreuse.

## Installation (serveur type Contabo)

Prérequis : Docker + le plugin compose (`apt install docker.io docker-compose-v2`
ou [Docker Engine](https://docs.docker.com/engine/install/)).

```bash
git clone https://github.com/bynouze/lazy-map.git
cd lazy-map
cp .env.example .env
nano .env          # voir ci-dessous
docker compose up -d --build
```

Au **premier démarrage**, le conteneur BRouter télécharge les données
cartographiques (~120 Mo pour l'Île-de-France) : comptez quelques minutes
avant que l'application réponde. Suivre l'avancement :

```bash
docker compose logs -f brouter
```

### Avec un nom de domaine (HTTPS automatique)

1. Créez un enregistrement DNS `A` pointant vers l'IP du serveur
   (ex. `velo.mondomaine.fr`) ;
2. dans `.env` : `DOMAIN=velo.mondomaine.fr` ;
3. ouvrez les ports 80 et 443 du pare-feu ;
4. `docker compose up -d` — Caddy obtient et renouvelle le certificat
   Let's Encrypt tout seul. L'application est sur `https://velo.mondomaine.fr`.

### Sans domaine (test rapide)

Laissez `DOMAIN=:8080` dans `.env` et ouvrez `http://IP_DU_SERVEUR:8080`.

## Couverture géographique

Les données de routage sont découpées en tuiles de 5° × 5°
([catalogue](https://brouter.de/brouter/segments4/)). Par défaut, `E0_N45`
couvre l'Île-de-France **et tout le quart centre-nord de la France**
(Paris, Orléans, Tours, Dijon, Lyon…).

Pour étendre la couverture, modifiez `BROUTER_TILES` dans `.env` puis
`docker compose restart brouter`. France métropolitaine entière (~1 Go) :

```
BROUTER_TILES=W5_N40 W5_N45 E0_N40 E0_N45 E0_N50 E5_N40 E5_N45
```

L'autocomplétion d'adresses couvre toute la France dans tous les cas ; si
vous demandez un itinéraire hors des tuiles installées, l'application
indique la tuile manquante à ajouter.

Les données OSM évoluent : pour mettre à jour les tuiles, supprimez le
volume (`docker compose down && docker volume rm lazy-map_segments`) puis
redémarrez.

## Comment marche le « twist » ?

Le moteur [BRouter](https://github.com/abrensch/brouter) permet de définir
des fonctions de coût sensibles à la pente. Lazy Map part des profils
officiels (`fastbike`, `trekking`, `gravel`) et génère à la volée des
variantes selon le curseur de paresse (`app/profiles.py`) :

| Paramètre BRouter | Rôle | paresse 0 | paresse 100 |
|---|---|---|---|
| `uphillcost` | coût par mètre de D+ → éviter de grimper | valeur d'origine | 180 (300 en gravel) |
| `downhillcutoff` | pente (%) sous laquelle descendre est « gratuit » → favorise les descentes douces | 1,5 | 4,5 |
| `downhillcost` | coût par mètre de D− au-delà du seuil → pénalise les descentes raides (freinage) | valeur d'origine | 90 (120 en gravel) |

Le profil gravel garde une forte préférence pour les chemins : il réagit donc
plus prudemment au curseur que route et VTC (c'est voulu).

À paresse 0, les profils officiels sont utilisés tels quels (= itinéraire
classique). Le temps et l'énergie affichés viennent du modèle cinématique
de BRouter (masse, puissance, traînée).

## Architecture

```
                   ┌──────────────────────────── docker compose ┐
 navigateur ─https─► caddy ──► app (FastAPI + interface web)    │
                   │             │ géocodage proxy ─────────────┼──► Géoplateforme IGN
                   │             │ /api/route /api/gpx          │
                   │             ▼                              │
                   │           brouter (Java, port 17777)       │
                   │             ▲ volume "profiles" partagé    │
                   │             ▲ volume "segments" (tuiles)   │
                   └─────────────────────────────────────────────┘
```

- `brouter/` — image Docker du moteur (release officielle épinglée), avec
  téléchargement automatique des tuiles au démarrage ;
- `app/` — backend FastAPI : proxy de géocodage, génération des profils
  paresseux, appel BRouter, export GPX, interface web statique (Leaflet +
  Chart.js embarqués, aucune dépendance CDN) ;
- `caddy/` — reverse proxy, HTTPS automatique.

### Endpoints API

| Endpoint | Description |
|---|---|
| `GET /api/geocode?q=…&lat=…&lon=…` | autocomplétion d'adresses (biais vers le centre de la carte) |
| `GET /api/reverse?lat=…&lon=…` | adresse la plus proche d'un point |
| `GET /api/route?from=lon,lat&to=lon,lat&bike=route\|vtc\|gravel&laziness=0..100` | itinéraire + statistiques |
| `GET /api/gpx?…` (mêmes paramètres) | téléchargement GPX |
| `GET /api/health` | état du moteur |

## Dépannage

- **« failed to bind host port 0.0.0.0:80 : address already in use »** :
  quelque chose écoute déjà sur le port 80 (ou 443). Identifiez-le :

  ```bash
  sudo ss -ltnp | grep -E ':(80|443)\s'
  ```

  - *C'est un serveur web par défaut inutilisé* (Apache/nginx installé avec
    le système) : libérez les ports puis relancez :

    ```bash
    sudo systemctl disable --now apache2   # ou nginx
    docker compose up -d
    ```

  - *C'est votre reverse proxy existant* (il héberge déjà d'autres sites) :
    laissez-lui 80/443 et passez Lazy Map derrière lui. Dans `.env` :

    ```
    DOMAIN=:8080
    HTTP_PORT=8081
    HTTPS_PORT=8444
    LOCAL_HTTP_PORT=127.0.0.1:8080
    ```

    puis `docker compose up -d`, et déclarez le site dans votre proxy.
    Exemple nginx (HTTPS ensuite via `certbot --nginx -d velo.mondomaine.fr`) :

    ```nginx
    server {
        listen 80;
        server_name velo.mondomaine.fr;
        location / {
            proxy_pass http://127.0.0.1:8080;
            proxy_set_header Host $host;
            proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
            proxy_set_header X-Forwarded-Proto $scheme;
        }
    }
    ```

    Exemple si le proxy existant est un Caddy :
    `velo.mondomaine.fr { reverse_proxy 127.0.0.1:8080 }`

- **« Zone non couverte… tuile X manquante »** : ajoutez la tuile à
  `BROUTER_TILES` puis `docker compose restart brouter`.
- **L'app ne démarre pas tout de suite** : le service `app` attend que
  `brouter` soit sain (téléchargement des tuiles au premier lancement) ;
  `docker compose logs -f brouter` pour suivre.
- **Pas de certificat HTTPS** : vérifiez que le DNS pointe bien vers le
  serveur et que les ports 80/443 sont ouverts ; `docker compose logs caddy`.
- **Mémoire** : BRouter tourne avec 512 Mo de heap par défaut ; pour la
  France entière, décommentez `BROUTER_JAVA_OPTS=-Xmx1g` dans `.env`.

## Crédits

[BRouter](https://github.com/abrensch/brouter) (MIT) ·
données [© OpenStreetMap contributors](https://www.openstreetmap.org/copyright) ·
[géocodage Géoplateforme IGN](https://geoservices.ign.fr/services-geoplateforme-geocodage) ·
[Leaflet](https://leafletjs.com) · [Chart.js](https://www.chartjs.org) ·
fonds de carte [OSM](https://operations.osmfoundation.org/policies/tiles/) et
[CyclOSM](https://www.cyclosm.org).
