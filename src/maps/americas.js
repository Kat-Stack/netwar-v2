export const AMERICAS_MAP = {
  id: 'americas',
  name: 'North & South America',
  W: 200,
  H: 260,
  bounds: { minLat: -56.0, maxLat: 62.0, minLng: -136.0, maxLng: -33.0 },
  defaultView: { center: [-79.0, 12.0], zoom: 2.35, pitch: 54, bearing: -10 },
  regions: [
    { id: 'americas', label: 'Americas', center: [-79.0, 12.0], zoom: 2.35 },
    { id: 'na', label: 'North America', center: [-96.0, 38.0], zoom: 3.7 },
    { id: 'sa', label: 'South America', center: [-60.0, -18.0], zoom: 3.4 }
  ],
  frontierStages: [
    {
      name: 'Stage 1: US Heartland',
      minDay: 1,
      minStreamers: 0,
      lat: 37.5,
      lng: -90.0,
      rx: 36,
      ry: 28,
      fullMap: false
    },
    {
      name: 'Stage 2: North America',
      minDay: 6,
      minStreamers: 6,
      lat: 32.0,
      lng: -95.0,
      rx: 62,
      ry: 46,
      fullMap: false
    },
    {
      name: 'Stage 3: Mesoamerica & Andes',
      minDay: 13,
      minStreamers: 11,
      lat: 10.0,
      lng: -82.0,
      rx: 72,
      ry: 72,
      fullMap: false
    },
    {
      name: 'Stage 4: Full Americas',
      minDay: 20,
      minStreamers: 18,
      lat: 10.0,
      lng: -78.0,
      rx: 140,
      ry: 160,
      fullMap: true
    }
  ],
  ridges: [
    { lat1: 56.0, lng1: -122.0, lat2: 32.0, lng2: -105.5, height: 12.5, widthDeg: 3.6 },
    { lat1: 30.0, lng1: -107.0, lat2: 17.0, lng2: -97.0, height: 8.5, widthDeg: 2.2 },
    { lat1: 45.0, lng1: -71.0, lat2: 33.5, lng2: -84.5, height: 5.5, widthDeg: 2.2 },
    { lat1: 9.0, lng1: -75.0, lat2: -16.0, lng2: -71.0, height: 14.5, widthDeg: 2.6 },
    { lat1: -16.0, lng1: -69.5, lat2: -52.0, lng2: -72.5, height: 14.0, widthDeg: 2.4 },
    { lat1: -14.0, lng1: -47.0, lat2: -24.0, lng2: -45.0, height: 6.2, widthDeg: 3.5 }
  ],
  hubs: [
    { id: 'nyc', name: 'NYC', desc: '+War Score & Chest', lat: 40.7128, lng: -74.006 },
    { id: 'la', name: 'LA', desc: '+War Score & Chest', lat: 34.0522, lng: -118.2437 },
    { id: 'austin', name: 'Austin', desc: '+War Score & Chest', lat: 30.2672, lng: -97.7431 },
    { id: 'miami', name: 'Miami', desc: '+War Score & Chest', lat: 25.7617, lng: -80.1918 },
    { id: 'cdmx', name: 'CDMX', desc: '+War Score & Chest', lat: 19.4326, lng: -99.1332 },
    { id: 'bogota', name: 'Bogotá', desc: '+War Score & Chest', lat: 4.711, lng: -74.0721 },
    { id: 'lima', name: 'Lima', desc: '+War Score & Chest', lat: -12.0464, lng: -77.0428 },
    { id: 'saopaulo', name: 'São Paulo', desc: '+War Score & Chest', lat: -23.5505, lng: -46.6333 },
    { id: 'buenosaires', name: 'Buenos Aires', desc: '+War Score & Chest', lat: -34.6037, lng: -58.3816 }
  ]
};
