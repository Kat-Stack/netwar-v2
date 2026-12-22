export const US_MAP = {
  id: 'us',
  name: 'Continental US',
  W: 240,
  H: 148,
  bounds: { minLat: 23.5, maxLat: 50.5, minLng: -126.0, maxLng: -65.0 },
  defaultView: { center: [-96.0, 38.5], zoom: 3.8, pitch: 42, bearing: 0 },
  // Real-world lat/lng mountain ridges for terrain height physics
  ridges: [
    // Rocky Mountains
    { lat1: 48.5, lng1: -114.0, lat2: 33.5, lng2: -105.5, height: 13.0, widthDeg: 3.2 },
    // Sierra Nevada / Cascades
    { lat1: 48.0, lng1: -121.5, lat2: 35.5, lng2: -118.5, height: 9.5, widthDeg: 1.7 },
    // Appalachians
    { lat1: 44.0, lng1: -71.5, lat2: 34.0, lng2: -84.0, height: 6.2, widthDeg: 2.0 }
  ],
  hubs: [
    { id: 'nyc', name: 'NYC', perk: 'hype', desc: '+25% Chat Fuel', lat: 40.7128, lng: -74.006 },
    { id: 'la', name: 'LA', perk: 'hype', desc: '+25% Chat Fuel', lat: 34.0522, lng: -118.2437 },
    { id: 'austin', name: 'Austin', perk: 'tech', desc: '-30% Tower Cost', lat: 30.2672, lng: -97.7431 },
    { id: 'denver', name: 'Denver', perk: 'highground', desc: '+2 Tower Radius', lat: 39.7392, lng: -104.9903 },
    { id: 'chicago', name: 'Chicago', perk: 'logistics', desc: '+20% Ooze Output', lat: 41.8781, lng: -87.6298 },
    { id: 'miami', name: 'Miami', perk: 'logistics', desc: '+20% Ooze Output', lat: 25.7617, lng: -80.1918 }
  ]
};
