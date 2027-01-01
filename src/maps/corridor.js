// High-granularity SafeZone Regional Theater (~1.5 miles/cell goo + street-level GPS!)
// DC -> Baltimore -> Philadelphia -> NYC -> Boston (260x240 = 62,400 cells)
export const CORRIDOR_MAP = {
  id: 'corridor',
  name: 'Northeast Corridor (1.5mi Granular)',
  W: 260,
  H: 240,
  bounds: { minLat: 38.3, maxLat: 42.9, minLng: -77.8, maxLng: -70.4 },
  defaultView: { center: [-74.3, 40.5], zoom: 6.5, pitch: 54, bearing: -12 },
  regions: [
    { id: 'nyc', label: 'NYC', center: [-74.0, 40.72], zoom: 8.5 },
    { id: 'philly', label: 'Philly', center: [-75.16, 39.95], zoom: 8.2 },
    { id: 'dc', label: 'DC / Balt', center: [-76.8, 39.1], zoom: 8.0 },
    { id: 'boston', label: 'Boston', center: [-71.06, 42.36], zoom: 8.2 }
  ],
  frontierStages: [
    {
      name: 'Stage 1: Tri-State Core',
      minDay: 1,
      minStreamers: 0,
      lat: 40.55,
      lng: -74.35,
      rx: 56,
      ry: 52,
      fullMap: false
    },
    {
      name: 'Stage 2: Philly & Hudson',
      minDay: 6,
      minStreamers: 5,
      lat: 40.35,
      lng: -74.8,
      rx: 95,
      ry: 86,
      fullMap: false
    },
    {
      name: 'Stage 3: DC to New England',
      minDay: 13,
      minStreamers: 9,
      lat: 40.5,
      lng: -74.4,
      rx: 135,
      ry: 120,
      fullMap: false
    },
    {
      name: 'Stage 4: Full Corridor',
      minDay: 20,
      minStreamers: 14,
      lat: 40.6,
      lng: -74.1,
      rx: 180,
      ry: 165,
      fullMap: true
    }
  ],
  // Catskills, Poconos, Blue Ridge / Appalachians for granular mountain-pass chokepoints
  ridges: [
    { lat1: 42.4, lng1: -74.6, lat2: 41.1, lng2: -75.8, height: 10.5, widthDeg: 0.45 },
    { lat1: 41.1, lng1: -75.8, lat2: 38.6, lng2: -77.7, height: 11.5, widthDeg: 0.55 },
    { lat1: 42.8, lng1: -73.2, lat2: 41.7, lng2: -73.4, height: 7.5, widthDeg: 0.35 }
  ],
  hubs: [
    { id: 'nyc', name: 'NYC', desc: '+War Score & Chest', lat: 40.7128, lng: -74.006 },
    { id: 'newark', name: 'Newark', desc: '+War Score & Chest', lat: 40.7357, lng: -74.1724 },
    { id: 'philly', name: 'Philadelphia', desc: '+War Score & Chest', lat: 39.9526, lng: -75.1652 },
    { id: 'baltimore', name: 'Baltimore', desc: '+War Score & Chest', lat: 39.2904, lng: -76.6122 },
    { id: 'dc', name: 'Washington DC', desc: '+War Score & Chest', lat: 38.9072, lng: -77.0369 },
    { id: 'boston', name: 'Boston', desc: '+War Score & Chest', lat: 42.3601, lng: -71.0589 }
  ]
};
