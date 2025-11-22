const { events } = require('../db');
const { v4: uuidv4 } = require('uuid');
(async function(){
  const id = uuidv4();
  const ev = {
    id,
    title: 'Community Clean-up Day',
    date: new Date(Date.now() + 7*24*60*60*1000),
    description: 'Join us for a community clean-up. Bring gloves and a smile!',
    roles: [
      { key: 'r1', title: 'Registration', slots: 2 },
      { key: 'r2', title: 'Trash Pickup', slots: 6 },
      { key: 'r3', title: 'Logistics', slots: 2 }
    ],
    createdAt: new Date(),
    durationHours: 4
  };
  await events.insert(ev);
  console.log('Inserted event', id);
})();
