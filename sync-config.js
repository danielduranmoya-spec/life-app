// Configuración de Firebase para sincronizar Life entre dispositivos (proyecto «Life», life-5c4f8).
// Estos dos valores son públicos (identifican el proyecto); la seguridad la dan las reglas de Firestore (firestore.rules).
window.LIFE_SYNC = {
  apiKey: 'AIzaSyDelny9rwBCX2TfUW--3S0m4N0BxZYg4FA',
  projectId: 'life-5c4f8',
  // lector de calendarios del campus e iCloud para el iPhone (worker/index.js en Cloudflare)
  calendarios: 'https://life-calendarios.lifecal-238743.workers.dev/'
};
