export const US_MAP = {
  id: 'us',
  name: 'Continental US',
  // 320x196 = 62,720 cells (fits Uint16 sparse wire format cleanly, ~10 mi/cell goo + street-level GPS!)
  W: 320,
  H: 196,
  bounds: { minLat: 23.5, maxLat: 50.5, minLng: -126.0, maxLng: -65.0 },
  defaultView: { center: [-94.0, 38.5], zoom: 4.0, pitch: 54, bearing: -8 },
  regions: [
    { id: 'us_east', label: 'East', center: [-80.0, 38.5], zoom: 4.8 },
    { id: 'us_central', label: 'Central', center: [-96.0, 37.0], zoom: 4.5 },
    { id: 'us_west', label: 'West', center: [-114.0, 38.5], zoom: 4.7 }
  ],
  frontierStages: [
    {
      name: 'Stage 1: The Crucible',
      minDay: 1,
      minStreamers: 0,
      lat: 39.2,
      lng: -82.5,
      rx: 62,
      ry: 45,
      fullMap: false
    },
    {
      name: 'Stage 2: The Heartland',
      minDay: 6,
      minStreamers: 5,
      lat: 35.8,
      lng: -91.0,
      rx: 104,
      ry: 74,
      fullMap: false
    },
    {
      name: 'Stage 3: Westward Push',
      minDay: 13,
      minStreamers: 9,
      lat: 38.5,
      lng: -101.0,
      rx: 144,
      ry: 98,
      fullMap: false
    },
    {
      name: 'Stage 4: Coast to Coast',
      minDay: 20,
      minStreamers: 14,
      lat: 38.5,
      lng: -96.0,
      rx: 185,
      ry: 125,
      fullMap: true
    }
  ],
  ridges: [
    { lat1: 48.5, lng1: -114.0, lat2: 33.5, lng2: -105.5, height: 13.0, widthDeg: 3.2 },
    { lat1: 48.0, lng1: -121.5, lat2: 35.5, lng2: -118.5, height: 9.5, widthDeg: 1.7 },
    { lat1: 44.0, lng1: -71.5, lat2: 34.0, lng2: -84.0, height: 6.2, widthDeg: 2.0 }
  ],
  hubs: [
    { id: 'nyc', name: 'NYC', desc: '+War Score & Chest', lat: 40.7128, lng: -74.006 },
    { id: 'chicago', name: 'Chicago', desc: '+War Score & Chest', lat: 41.8781, lng: -87.6298 },
    { id: 'miami', name: 'Miami', desc: '+War Score & Chest', lat: 25.7617, lng: -80.1918 },
    { id: 'austin', name: 'Austin', desc: '+War Score & Chest', lat: 30.2672, lng: -97.7431 },
    { id: 'denver', name: 'Denver', desc: '+War Score & Chest', lat: 39.7392, lng: -104.9903 },
    { id: 'la', name: 'LA', desc: '+War Score & Chest', lat: 34.0522, lng: -118.2437 }
  ]
};
