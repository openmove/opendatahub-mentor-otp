// SPDX-FileCopyrightText: NOI Techpark <digital@noi.bz.it>
//
// SPDX-License-Identifier: AGPL-3.0-or-later

// Replaces `@opentripplanner/geocoder` (see the NormalModuleReplacementPlugin in
// craco.config.js) to add the geocoder type OJP: places are searched with the OJP
// LocationInformationRequest (LIR) instead of Pelias (#403).
//
// The /esm path is used on purpose: the replacement only matches the bare package
// and its /lib path, so this import still resolves to the original geocoder.
import * as OJP from 'ojp-sdk'
import getVendorGeocoder from '@opentripplanner/geocoder/esm'
import memoize from 'lodash.memoize'

/**
 * Converts an OJP place into the GeoJSON feature Pelias returned for it, which is
 * what the location field, the favorites and the POI viewer read.
 */
function toFeature({
  address,
  geoPosition,
  name,
  pointOfInterest,
  stopPlace,
  topographicPlace
}) {
  const { latitude: lat, longitude: lon } = geoPosition
  const label = name.text
  const stopId = stopPlace?.stopPlaceRef
  const placeName =
    (
      stopPlace?.stopPlaceName ??
      topographicPlace?.topographicPlaceName ??
      (address ?? pointOfInterest)?.name
    )?.text ?? label

  // Except for stops, the OJP proxy sends the Pelias gid (source:layer:id) as code.
  // Keeping the same gid lets the favorites saved from Pelias still match.
  const gid = stopId
    ? `otp:stops:${stopId}`
    : topographicPlace?.topographicPlaceCode ??
      (address ?? pointOfInterest)?.publicCode
  const [source, layer, ...id] = gid?.split(':') ?? []

  return {
    geometry: { coordinates: [lon, lat], type: 'Point' },
    properties: {
      // The POI viewer reads the stop from here.
      addendum: stopId && {
        stop: { gtfsId: stopId, lat, lon, name: placeName }
      },
      gid,
      housenumber: address?.houseNumber,
      id: id.join(':'),
      label,
      layer,
      // LIR has no region, which the location field shows after the town: take both
      // from the label ("Museion, Bolzano, BZ, Italy" -> "Bolzano, BZ").
      locality: label.startsWith(`${placeName}, `)
        ? label
            .slice(placeName.length + 2)
            .split(', ')
            .slice(0, -1)
            .join(', ')
        : undefined,
      name: placeName,
      source,
      source_id: id.join(':'),
      street: address?.street
    },
    type: 'Feature'
  }
}

async function fetchPlaces(sdk, text, { boundary, focusPoint }) {
  const request =
    sdk.requests.LocationInformationRequest.initWithLocationName(text)
  const { initialInput } = request.payload
  // The SDK only sets a name or a box, but the service takes them together. It
  // writes the keys in this order, which must follow the XSD.
  /* eslint-disable sort-keys, sort-keys-fix/sort-keys-fix */
  // Asks for the places near the user or the other end of the trip first. The
  // ojp-proxy ignores it for now (12/2026), so results are not ranked by distance.
  if (focusPoint) {
    initialInput.geoPosition = {
      longitude: focusPoint.lon,
      latitude: focusPoint.lat
    }
  }
  if (boundary?.rect) {
    const { maxLat, maxLon, minLat, minLon } = boundary.rect
    initialInput.geoRestriction = {
      rectangle: {
        upperLeft: { longitude: minLon, latitude: maxLat },
        lowerRight: { longitude: maxLon, latitude: minLat }
      }
    }
  }
  /* eslint-enable sort-keys, sort-keys-fix/sort-keys-fix */
  const response = await request.fetchResponse(sdk)
  if (!response.ok) throw response.error
  return {
    features: response.value.placeResult.map(({ place }) => toFeature(place)),
    type: 'FeatureCollection'
  }
}

// Memoized like the vendor one, as it is called for every search.
const getGeocoder = memoize((geocoderConfig) => {
  if (geocoderConfig?.type !== 'OJP') return getVendorGeocoder(geocoderConfig)

  // The LIR service only searches by name, so coordinates still go to Pelias.
  const pelias = getVendorGeocoder({ ...geocoderConfig, type: 'PELIAS' })
  const sdk = OJP.SDK.create('OTP-RR', {
    authToken: null,
    url: geocoderConfig.lirUrl
  })

  return {
    // The SDK cannot cancel a request. Reject as soon as the caller aborts, or a slow
    // answer to an older text would replace the results of the current one.
    autocomplete: ({ options, text }) =>
      Promise.race([
        fetchPlaces(sdk, text, geocoderConfig),
        new Promise((resolve, reject) => {
          options?.signal?.addEventListener('abort', () =>
            reject(new DOMException('The search was aborted', 'AbortError'))
          )
        })
      ]),
    getLocationFromGeocodedFeature: (feature) =>
      pelias.getLocationFromGeocodedFeature(feature),
    reverse: (query) => pelias.reverse(query),
    search: ({ text }) => fetchPlaces(sdk, text, geocoderConfig)
  }
})

export default getGeocoder
