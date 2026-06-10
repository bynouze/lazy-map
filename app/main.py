"""Lazy Map — calculateur d'itinéraires vélo qui économise tes jambes.

Petit backend FastAPI :
- proxy de géocodage (adresses + lieux) vers la Géoplateforme IGN ;
- calcul d'itinéraire via le serveur BRouter local, avec génération de
  profils « paresseux » (voir profiles.py) ;
- export GPX ;
- sert l'interface web statique.
"""
from __future__ import annotations

import math
import os
import re
from contextlib import asynccontextmanager
from typing import Literal

import httpx
from fastapi import FastAPI, HTTPException, Query
from fastapi.responses import Response
from fastapi.staticfiles import StaticFiles

import profiles

BROUTER_URL = os.environ.get("BROUTER_URL", "http://brouter:17777")
# Géocodage : API de la Géoplateforme IGN (successeur de l'API Adresse),
# gratuite, sans clé, couvre adresses ET lieux (POI) pour toute la France.
GEOCODER_URL = os.environ.get("GEOCODER_URL", "https://data.geopf.fr/geocodage")
STATIC_DIR = os.path.join(os.path.dirname(os.path.abspath(__file__)), "static")

Bike = Literal["route", "vtc", "gravel"]


@asynccontextmanager
async def lifespan(app: FastAPI):
    app.state.http = httpx.AsyncClient(timeout=httpx.Timeout(120.0, connect=10.0))
    yield
    await app.state.http.aclose()


app = FastAPI(title="Lazy Map", lifespan=lifespan)


# ---------------------------------------------------------------- utilitaires

def _parse_point(value: str, name: str) -> tuple[float, float]:
    try:
        lon_s, lat_s = value.split(",")
        lon, lat = float(lon_s), float(lat_s)
    except ValueError:
        raise HTTPException(400, f"paramètre '{name}' invalide, attendu 'lon,lat'")
    if not (-180.0 <= lon <= 180.0 and -90.0 <= lat <= 90.0):
        raise HTTPException(400, f"coordonnées hors limites pour '{name}'")
    return lon, lat


def _haversine_m(lon1: float, lat1: float, lon2: float, lat2: float) -> float:
    r = 6371000.0
    p1, p2 = math.radians(lat1), math.radians(lat2)
    dp = p2 - p1
    dl = math.radians(lon2 - lon1)
    a = math.sin(dp / 2) ** 2 + math.cos(p1) * math.cos(p2) * math.sin(dl / 2) ** 2
    return 2 * r * math.asin(math.sqrt(a))


def _track_points(coords: list) -> tuple[list, float]:
    """Points [lon, lat, ele, distance cumulée m] + dénivelé négatif filtré.

    Le D− est calculé par hystérésis de 10 m (même esprit que le filtrage du
    « filtered ascend » de BRouter) pour ignorer le bruit altimétrique.
    """
    points: list = []
    cum = 0.0
    prev = None
    for c in coords:
        if prev is not None:
            cum += _haversine_m(prev[0], prev[1], c[0], c[1])
        ele = round(float(c[2]), 1) if len(c) > 2 else None
        points.append([c[0], c[1], ele, round(cum)])
        prev = c

    descend = 0.0
    ref = None
    for p in points:
        if p[2] is None:
            continue
        if ref is None:
            ref = p[2]
            continue
        d = p[2] - ref
        if d >= 10.0:
            ref = p[2]
        elif d <= -10.0:
            descend += -d
            ref = p[2]
    return points, descend


def _ensure_profile(bike: str, laziness: int) -> str:
    try:
        return profiles.ensure_profile(bike, laziness)
    except FileNotFoundError as e:
        raise HTTPException(503, f"moteur d'itinéraire pas encore prêt : {e}") from e


async def _call_brouter(lonlats: str, profile: str, fmt: str) -> httpx.Response:
    params = {
        "lonlats": lonlats,
        "profile": profile,
        "alternativeidx": "0",
        "format": fmt,
    }
    try:
        r = await app.state.http.get(f"{BROUTER_URL}/brouter", params=params)
    except httpx.HTTPError as e:
        raise HTTPException(503, f"moteur d'itinéraire injoignable : {e}") from e
    if r.status_code != 200:
        msg = r.text.strip()
        m = re.search(r"datafile (\S+\.rd5) not found", msg)
        if m:
            raise HTTPException(
                422,
                "Zone non couverte par les données installées : il manque la "
                f"tuile {m.group(1)}. Ajoutez-la à BROUTER_TILES (voir README) "
                "puis redémarrez.",
            )
        if "no track found" in msg.lower():
            raise HTTPException(422, "Aucun itinéraire trouvé entre ces deux points.")
        raise HTTPException(422, f"Calcul impossible : {msg or 'erreur inconnue'}")
    return r


# ----------------------------------------------------------------- géocodage

def _first(value) -> str:
    """Les champs des POI Géoplateforme sont des listes ; ceux des adresses non."""
    if isinstance(value, list):
        return str(value[0]) if value else ""
    return str(value) if value else ""


@app.get("/api/geocode")
async def geocode(
    q: str = Query(min_length=3, max_length=200),
    lat: float | None = None,
    lon: float | None = None,
):
    """Autocomplétion d'adresses et de lieux (Géoplateforme IGN, France)."""
    params: dict = {"q": q, "limit": 6, "autocomplete": 1, "index": "address,poi"}
    if lat is not None and lon is not None:
        params["lat"] = lat
        params["lon"] = lon
    try:
        r = await app.state.http.get(f"{GEOCODER_URL}/search", params=params, timeout=10.0)
        r.raise_for_status()
    except httpx.HTTPError as e:
        raise HTTPException(502, f"service d'adresses injoignable : {e}") from e
    results = []
    for feat in r.json().get("features", []):
        props = feat.get("properties", {})
        coords = feat.get("geometry", {}).get("coordinates", [None, None])
        if props.get("_type") == "poi":
            place = " ".join(x for x in (_first(props.get("postcode")), _first(props.get("city"))) if x)
            label = props.get("toponym") or _first(props.get("name"))
            if place:
                label = f"{label} ({place})"
            categories = props.get("category") or []
            context = ", ".join(str(c) for c in categories[:2])
        else:
            label = props.get("label", "")
            context = props.get("context", "")
        if label:
            results.append({"label": label, "context": context, "lon": coords[0], "lat": coords[1]})
    return {"results": results}


@app.get("/api/reverse")
async def reverse(lat: float, lon: float):
    """Adresse la plus proche d'un point (géocodage inverse)."""
    fallback = f"{lat:.5f}, {lon:.5f}"
    try:
        r = await app.state.http.get(
            f"{GEOCODER_URL}/reverse",
            params={"lat": lat, "lon": lon, "index": "address"},
            timeout=10.0,
        )
        r.raise_for_status()
        feats = r.json().get("features", [])
        if feats:
            props = feats[0]["properties"]
            # le label Géoplateforme peut contenir la liste des villes ;
            # on reconstruit un libellé propre à partir des champs
            label = " ".join(
                x for x in (
                    _first(props.get("name")) or _first(props.get("street")),
                    _first(props.get("postcode")),
                    _first(props.get("city")),
                ) if x
            ) or props.get("label") or fallback
        else:
            label = fallback
    except (httpx.HTTPError, KeyError, IndexError, ValueError):
        label = fallback
    return {"label": label}


# ----------------------------------------------------------------- itinéraire

@app.get("/api/route")
async def route(
    from_: str = Query(alias="from"),
    to: str = Query(),
    bike: Bike = "vtc",
    laziness: int = Query(50, ge=0, le=100),
):
    """Calcule l'itinéraire et retourne tracé + statistiques."""
    f_lon, f_lat = _parse_point(from_, "from")
    t_lon, t_lat = _parse_point(to, "to")
    profile = _ensure_profile(bike, laziness)
    r = await _call_brouter(f"{f_lon},{f_lat}|{t_lon},{t_lat}", profile, "geojson")
    try:
        feature = r.json()["features"][0]
        props = feature["properties"]
        coords = feature["geometry"]["coordinates"]
    except (ValueError, KeyError, IndexError) as e:
        raise HTTPException(502, f"réponse du moteur illisible : {e}") from e

    points, descend = _track_points(coords)

    def _int(key: str) -> int | None:
        try:
            return int(props[key])
        except (KeyError, TypeError, ValueError):
            return None

    return {
        "bike": bike,
        "laziness": laziness,
        "profile": profile,
        "distance_m": _int("track-length"),
        "ascend_m": _int("filtered ascend"),
        "descend_m": round(descend),
        "time_s": _int("total-time"),
        "energy_j": _int("total-energy"),
        "points": points,
    }


@app.get("/api/gpx")
async def gpx(
    from_: str = Query(alias="from"),
    to: str = Query(),
    bike: Bike = "vtc",
    laziness: int = Query(50, ge=0, le=100),
):
    """Exporte l'itinéraire au format GPX (altitudes incluses)."""
    f_lon, f_lat = _parse_point(from_, "from")
    t_lon, t_lat = _parse_point(to, "to")
    profile = _ensure_profile(bike, laziness)
    r = await _call_brouter(f"{f_lon},{f_lat}|{t_lon},{t_lat}", profile, "gpx")
    name = f"Lazy Map — {bike} (paresse {laziness})"
    body = re.sub(r"<name>.*?</name>", f"<name>{name}</name>", r.text, count=1)
    filename = f"lazy-map_{bike}_p{laziness}.gpx"
    return Response(
        content=body,
        media_type="application/gpx+xml",
        headers={"Content-Disposition": f'attachment; filename="{filename}"'},
    )


@app.get("/api/health")
async def health():
    """Vérifie que le moteur BRouter répond et que les profils sont en place."""
    base_ok = (profiles.PROFILES_DIR / "trekking.brf").exists()
    try:
        await app.state.http.get(f"{BROUTER_URL}/brouter/profile", timeout=5.0)
        brouter_ok = True
    except httpx.HTTPError:
        brouter_ok = False
    status = "ok" if (base_ok and brouter_ok) else "starting"
    code = 200 if status == "ok" else 503
    return Response(
        content=f'{{"status": "{status}", "brouter": {str(brouter_ok).lower()}, '
        f'"profiles": {str(base_ok).lower()}}}',
        media_type="application/json",
        status_code=code,
    )


# ------------------------------------------------------------------ interface

app.mount("/", StaticFiles(directory=STATIC_DIR, html=True), name="static")
