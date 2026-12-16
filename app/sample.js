// The sample trip of the demo. Also used by the tests.

import { newTrip, putActivity, putDayNote, putFlight, putStay } from './model.js';

export function sampleTrip() {
  const trip = newTrip({
    name: 'Lisbon', destination: 'Lisbon, Portugal', startDate: '2027-05-03', endDate: '2027-05-07',
    notes: 'Long weekend plus two days.\nCheck the weather before packing.',
  });
  const add = (date, startTime, endTime, title, more = {}) => putActivity(trip, { date, startTime, endTime, title, ...more });
  add('2027-05-03', '10:00', '', 'Arrive LIS, taxi to hotel', { cost: '20', currency: 'EUR' });
  add('2027-05-03', '15:00', '17:00', 'Walk in Alfama', { place: 'Alfama' });
  add('2027-05-04', '09:30', '12:00', 'Tram 28 and Castelo de São Jorge', { place: 'Castelo de São Jorge', cost: '15', currency: 'EUR' });
  add('2027-05-04', '', '', 'Dinner somewhere with fado');
  add('2027-05-05', '09:00', '', 'Train to Sintra', { place: 'Rossio station', url: 'https://www.cp.pt/', notes: 'Trains leave often.\nSit on the right.' });
  add('2027-05-05', '11:00', '13:00', 'Palácio da Pena', { place: 'Sintra', cost: '14', currency: 'EUR' });
  add(null, '', '', 'Day trip to Cascais, if the weather is good');
  putDayNote(trip, '2027-05-05', { title: 'Sintra', notes: 'Wear good shoes.' });
  putFlight(trip, { from: 'Madrid (MAD)', to: 'Lisbon (LIS)', departDate: '2027-05-03', departTime: '08:40', arriveDate: '2027-05-03', arriveTime: '09:05', airline: 'Sample Air', number: 'SA 101', seat: '12A', bookingRef: 'QWE123' });
  putFlight(trip, { from: 'Lisbon (LIS)', to: 'Madrid (MAD)', departDate: '2027-05-07', departTime: '18:45', arriveDate: '2027-05-07', arriveTime: '21:05', airline: 'Sample Air', number: 'SA 102', seat: '14C', bookingRef: 'QWE123', notes: 'Terminal 1' });
  putStay(trip, { name: 'Hotel Alfama', address: 'Rua dos Remédios 1, Lisbon', checkIn: '2027-05-03', checkOut: '2027-05-05', bookingRef: 'ABC123' });
  putStay(trip, { name: 'Pensão Central', address: 'Rossio, Lisbon', checkIn: '2027-05-05', checkOut: '2027-05-07', bookingRef: 'XY-99' });
  return trip;
}
