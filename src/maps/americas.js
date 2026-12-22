export const AMERICAS_MAP = {
  id: 'americas',
  name: 'North & South America',
  W: 200,
  H: 260,
  bounds: { minLat: -56.0, maxLat: 62.0, minLng: -136.0, maxLng: -33.0 },
  defaultView: { center: [-79.0, 12.0], zoom: 2.15, pitch: 38, bearing: 0 },
  // Real-world lat/lng mountain spines for Creeper World terrain elevation physics
  ridges: [
    // Rocky Mountains
    { lat1: 56.0, lng1: -122.0, lat2: 32.0, lng2: -105.5, height: 12.5, widthDeg: 3.6 },
    // Sierra Madre
    { lat1: 30.0, lng1: -107.0, lat2: 17.0, lng2: -97.0, height: 8.5, widthDeg: 2.2 },
    // Appalachians
    { lat1: 45.0, lng1: -71.0, lat2: 33.5, lng2: -84.5, height: 5.5, widthDeg: 2.2 },
    // Northern Andes (Colombia -> Peru)
    { lat1: 9.0, lng1: -75.0, lat2: -16.0, lng2: -71.0, height: 14.5, widthDeg: 2.6 },
    // Southern Andes (Bolivia/Chile -> Patagonia)
    { lat1: -16.0, lng1: -69.5, lat2: -52.0, lng2: -72.5, height: 14.0, widthDeg: 2.4 },
    // Brazilian Highlands
    { lat1: -14.0, lng1: -47.0, lat2: -24.0, lng2: -45.0, height: 6.2, widthDeg: 3.5 }
  ],
  hubs: [
    { id: 'nyc', name: 'NYC', perk: 'hype', desc: '+25% Chat Fuel', lat: 40.7128, lng: -74.006 },
    { id: 'la', name: 'LA', perk: 'hype', desc: '+25% Chat Fuel', lat: 34.0522, lng: -118.2437 },
    { id: 'austin', name: 'Austin', perk: 'tech', desc: '-30% Tower Cost', lat: 30.2672, lng: -97.7431 },
    { id: 'miami', name: 'Miami', perk: 'logistics', desc: '+20% Ooze Output', lat: 25.7617, lng: -80.1918 },
    { id: 'cdmx', name: 'CDMX', perk: 'highground', desc: '+2 Tower Radius', lat: 19.4326, lng: -99.1332 },
    { id: 'bogota', name: 'Bogotá', perk: 'highground', desc: '+2 Tower Radius', lat: 4.711, lng: -74.0721 },
    { id: 'lima', name: 'Lima', perk: 'tech', desc: '-30% Tower Cost', lat: -12.0464, lng: -77.0428 },
    { id: 'saopaulo', name: 'São Paulo', perk: 'hype', desc: '+25% Chat Fuel', lat: -23.5505, lng: -46.6333 },
    { id: 'buenosaires', name: 'Buenos Aires', perk: 'logistics', desc: '+20% Ooze Output', lat: -34.6037, lng: -58.3816 }
  ]
};
