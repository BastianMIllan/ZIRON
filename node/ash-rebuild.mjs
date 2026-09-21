import { createDemo, publicSupply, claimProof } from '../web/js/model.js';
import { units } from '../ash/src/util.js';

const model = await createDemo();
const supply = publicSupply(model);
const proof = await claimProof(model);
console.log('ASH//1 / same seeded fixture as the browser');
console.log('records:', model.state.history.length, '/ accepted:', model.state.accepted, '/ refused:', model.state.rejected);
console.log('burned:', units(supply.totalBurned), '/ issued:', units(supply.issued), '/ unclaimed:', units(supply.unclaimed));
console.log('claim root:', model.root.root);
console.log('invariant:', supply.holds ? 'HOLDS' : 'BROKEN');
console.log('inclusion proof:', proof.ok ? 'VERIFIED' : 'FAILED');
if (!supply.holds || !proof.ok) process.exitCode = 1;
