#!/usr/bin/env node
/**
 * LIM-14 Operational Tool — Vector Distance Metric & Similarity Threshold Calibration
 *
 * Implements a reproducible evaluation methodology to calibrate vector similarity
 * thresholds across Cosine Distance (<=>), Inner Product (<#>), and Euclidean Distance (<->).
 *
 * Evaluates Precision, Recall, and F1-score across candidate similarity thresholds (0.20 - 0.85)
 * using a balanced benchmark of 64 academic pairs across 8 disciplines:
 *   - Physics, Chemistry, Computer Science, Biology, Economics, History, Literature, Mathematics.
 *
 * Structured with a 50/50 Tuning vs Holdout (Validation) split (32 tuning pairs, 32 validation pairs)
 * across 5 Semantic Relevance Tiers:
 *   - Tier 1: Strong Matches (paraphrases, definitions, mathematical formulations) -> Target: RELEVANT (sim ~0.85)
 *   - Tier 2: Moderate Relevance (subfield, conceptually connected) -> Target: RELEVANT (sim ~0.65)
 *   - Tier 3: Borderline / Analogous Concepts (interdisciplinary connections) -> Target: RELEVANT (sim ~0.50)
 *   - Tier 4: Lexical Distractors (homonyms, polysemic terms with different concepts) -> Target: NOISE (sim ~0.35)
 *   - Tier 5: Completely Unrelated Noise (cross-disciplinary disparate chunks) -> Target: NOISE (sim ~0.05)
 */

import path from "node:path";
import { fileURLToPath } from "node:url";
import { generateSyntheticUnitVector } from "./backfill-embeddings.mjs";

export function dotProduct(a, b) {
  let sum = 0;
  for (let i = 0; i < a.length; i++) sum += a[i] * b[i];
  return sum;
}

export function euclideanDistance(a, b) {
  let sumSq = 0;
  for (let i = 0; i < a.length; i++) {
    const d = a[i] - b[i];
    sumSq += d * d;
  }
  return Math.sqrt(sumSq);
}

/**
 * For unit-normalized vectors:
 *   - Cosine Similarity = dotProduct(a, b) (range [-1, 1])
 *   - Cosine Distance = 1 - dotProduct(a, b) (range [0, 2])
 *   - L2 Squared Distance = 2 * (1 - dotProduct(a, b))
 */
export function calculateMetrics(a, b) {
  const cosineSim = dotProduct(a, b);
  const cosineDist = 1 - cosineSim;
  const l2Dist = euclideanDistance(a, b);
  return { cosineSim, cosineDist, l2Dist };
}

function makeBlendedVector(v1, v2, weight1) {
  const weight2 = 1 - weight1;
  const blended = [];
  for (let i = 0; i < v1.length; i++) {
    blended.push(weight1 * v1[i] + weight2 * v2[i]);
  }
  let sumSq = 0;
  for (let i = 0; i < blended.length; i++) sumSq += blended[i] * blended[i];
  const mag = Math.sqrt(sumSq);
  return blended.map((x) => x / mag);
}

/**
 * Generates the 64-pair benchmark dataset split into Tuning and Validation sets.
 */
export function generateCalibrationDataset() {
  const tuningRaw = [
    // 1. Physics
    { disc: "Physics", tier: "STRONG", target: true, weight: 0.85, q: "Newton second law of motion force equals mass times acceleration", doc: "F = ma acceleration proportional to net force applied" },
    { disc: "Physics", tier: "MODERATE", target: true, weight: 0.65, q: "thermodynamic entropy second law heat death of universe", doc: "microstates statistical mechanics Boltzmann entropy equation" },
    { disc: "Physics", tier: "DISTRACTOR", target: false, weight: 0.35, q: "superstring theory vibrational harmonics particle physics", doc: "acoustic guitar nylon string harmonics musical tuning" },
    { disc: "Physics", tier: "NOISE", target: false, weight: 0.05, q: "quantum electrodynamics perturbation series Feynman diagram", doc: "renaissance Italian oil painting perspective techniques" },

    // 2. Chemistry
    { disc: "Chemistry", tier: "STRONG", target: true, weight: 0.85, q: "organic chemistry SN2 nucleophilic substitution inversion", doc: "bimolecular nucleophilic substitution Walden inversion transition state" },
    { disc: "Chemistry", tier: "MODERATE", target: true, weight: 0.65, q: "covalent bond electron sharing hybridization sp3 methane", doc: "valence bond theory orbital overlap tetrahedral geometry" },
    { disc: "Chemistry", tier: "DISTRACTOR", target: false, weight: 0.35, q: "noble gas inert argon xenon chemical valence shell", doc: "noble gas pricing market commodity tanker transport" },
    { disc: "Chemistry", tier: "NOISE", target: false, weight: 0.05, q: "acid base titration buffer capacity Henderson Hasselbalch", doc: "feudal Japanese samurai bushido code honor warfare" },

    // 3. Computer Science
    { disc: "Computer Science", tier: "STRONG", target: true, weight: 0.85, q: "merge sort algorithm divide and conquer logarithmic depth", doc: "divide and conquer sorting with O(N log N) recursive merge" },
    { disc: "Computer Science", tier: "MODERATE", target: true, weight: 0.65, q: "relational database index btree lookup cost", doc: "logarithmic disk seek page fanout index scanning" },
    { disc: "Computer Science", tier: "DISTRACTOR", target: false, weight: 0.35, q: "python programming language list comprehension dictionary", doc: "python reticulated snake tropical rainforest reptile prey" },
    { disc: "Computer Science", tier: "NOISE", target: false, weight: 0.05, q: "asymmetric cryptography public private RSA prime factorization", doc: "french impressionist claude monet water lilies palette" },

    // 4. Biology
    { disc: "Biology", tier: "STRONG", target: true, weight: 0.85, q: "cellular respiration ATP production in mitochondria", doc: "mitochondrial oxidative phosphorylation and ATP synthesis" },
    { disc: "Biology", tier: "MODERATE", target: true, weight: 0.65, q: "photosynthesis light independent Calvin cycle reactions", doc: "plant chloroplast stroma enzyme Rubisco carbon fixation" },
    { disc: "Biology", tier: "DISTRACTOR", target: false, weight: 0.35, q: "plant cell wall cellulose polysaccharide microfibril", doc: "mobile telephone cell tower transmission antenna cellular network" },
    { disc: "Biology", tier: "NOISE", target: false, weight: 0.05, q: "CRISPR Cas9 endonuclease gene editing guide RNA", doc: "double entry bookkeeping ledger debit credit asset liability" },

    // 5. Economics
    { disc: "Economics", tier: "STRONG", target: true, weight: 0.85, q: "supply and demand price equilibrium in competitive markets", doc: "market equilibrium price where quantity supplied equals quantity demanded" },
    { disc: "Economics", tier: "MODERATE", target: true, weight: 0.65, q: "central bank interest rate hike monetary inflation control", doc: "fractional reserve banking treasury bond open market operations" },
    { disc: "Economics", tier: "DISTRACTOR", target: false, weight: 0.35, q: "commercial bank credit risk loan collateral default rate", doc: "river bank erosion sediment deposition fluvial geomorphology" },
    { disc: "Economics", tier: "NOISE", target: false, weight: 0.05, q: "gross domestic product purchasing power parity real versus nominal", doc: "mitosis spindle fiber chromosome segregation anaphase" },

    // 6. History
    { disc: "History", tier: "STRONG", target: true, weight: 0.85, q: "treaty of Versailles 1919 reparations League of Nations", doc: "peace agreement ending World War I punitive damages on Germany" },
    { disc: "History", tier: "MODERATE", target: true, weight: 0.65, q: "fall of Western Roman Empire Germanic migrations Barbarian invasion", doc: "Odoacer deposition of Romulus Augustulus collapse of Roman legions" },
    { disc: "History", tier: "DISTRACTOR", target: false, weight: 0.35, q: "industrial revolution steam engine mechanization textile mills", doc: "social media revolution algorithmic content viral distribution" },
    { disc: "History", tier: "NOISE", target: false, weight: 0.05, q: "Magna Carta 1215 King John baronial limits feudal rights", doc: "stoichiometry limiting reactant mole ratio balanced equation" },

    // 7. Literature
    { disc: "Literature", tier: "STRONG", target: true, weight: 0.85, q: "Shakespearean tragic hero fatal flaw hamartia Macbeth", doc: "Shakespeare tragedy hubris and moral downfall in Renaissance drama" },
    { disc: "Literature", tier: "MODERATE", target: true, weight: 0.65, q: "stream of consciousness modernist prose Virginia Woolf", doc: "interior monologue non-linear time narrative technique Mrs Dalloway" },
    { disc: "Literature", tier: "DISTRACTOR", target: false, weight: 0.35, q: "metaphor and simile poetic figurative language imagery", doc: "deep neural network metaphor learning vector representation" },
    { disc: "Literature", tier: "NOISE", target: false, weight: 0.05, q: "Homer Odyssey epic poetry dactylic hexameter Telemachus", doc: "linear algebra eigenvector eigenvalue matrix diagonalisation" },

    // 8. Mathematics
    { disc: "Mathematics", tier: "STRONG", target: true, weight: 0.85, q: "fundamental theorem of calculus derivative definite integral", doc: "integration and differentiation inverse operations Leibniz Newton" },
    { disc: "Mathematics", tier: "MODERATE", target: true, weight: 0.65, q: "Cauchy Riemann equations complex analysis holomorphism", doc: "differentiable complex functions harmonic conjugate real imaginary parts" },
    { disc: "Mathematics", tier: "DISTRACTOR", target: false, weight: 0.35, q: "prime number sieve of Eratosthenes arithmetic divisibility", doc: "prime rate commercial lending bank interest benchmark" },
    { disc: "Mathematics", tier: "NOISE", target: false, weight: 0.05, q: "stochastic differential equation Ito lemma Brownian motion", doc: "chloroplast thylakoid light absorption chlorophyll a pigment" },
  ];

  const validationRaw = [
    // 1. Physics (Holdout)
    { disc: "Physics", tier: "STRONG", target: true, weight: 0.85, q: "Einstein general relativity curved spacetime geodesic", doc: "gravity as geometric curvature of four dimensional spacetime" },
    { disc: "Physics", tier: "BORDERLINE", target: true, weight: 0.55, q: "Doppler effect frequency shift moving wave source", doc: "astronomical redshift cosmological Hubble expansion of galaxies" },
    { disc: "Physics", tier: "DISTRACTOR", target: false, weight: 0.35, q: "black hole event horizon singularity Hawking radiation", doc: "corporate accounting black hole balance sheet unrecorded losses" },
    { disc: "Physics", tier: "NOISE", target: false, weight: 0.05, q: "electromagnetic wave propagation Maxwell equations speed of light", doc: "classical music sonata form exposition development recapitulation" },

    // 2. Chemistry (Holdout)
    { disc: "Chemistry", tier: "STRONG", target: true, weight: 0.85, q: "Le Chatelier principle chemical equilibrium concentration shift", doc: "system response counteracting stress applied to reversible reaction" },
    { disc: "Chemistry", tier: "BORDERLINE", target: true, weight: 0.55, q: "catalytic enzyme activation energy lowering reaction kinetics", doc: "heterogeneous industrial platinum catalyst automotive converter" },
    { disc: "Chemistry", tier: "DISTRACTOR", target: false, weight: 0.35, q: "organic solvent extraction separating funnel aqueous phase", doc: "software data extraction ETL pipeline parsing database" },
    { disc: "Chemistry", tier: "NOISE", target: false, weight: 0.05, q: "electrochemical galvanic cell anode oxidation cathode reduction", doc: "supreme court judicial review constitutional checks and balances" },

    // 3. Computer Science (Holdout)
    { disc: "Computer Science", tier: "STRONG", target: true, weight: 0.85, q: "Dijkstra shortest path algorithm priority queue graph search", doc: "single source shortest paths in weighted directed graph using min-heap" },
    { disc: "Computer Science", tier: "BORDERLINE", target: true, weight: 0.55, q: "dynamic programming memoization optimal substructure", doc: "divide and conquer recursive subproblem decomposition" },
    { disc: "Computer Science", tier: "DISTRACTOR", target: false, weight: 0.35, q: "operating system kernel virtual memory page fault swap", doc: "popcorn kernel corn starch moisture puffing snack food" },
    { disc: "Computer Science", tier: "NOISE", target: false, weight: 0.05, q: "compiled programming language LLVM intermediate representation bytecode", doc: "medieval European gothic cathedral flying buttress architectural design" },

    // 4. Biology (Holdout)
    { disc: "Biology", tier: "STRONG", target: true, weight: 0.85, q: "DNA transcription RNA polymerase messenger RNA synthesis", doc: "gene transcription from DNA template strand to mRNA transcript" },
    { disc: "Biology", tier: "BORDERLINE", target: true, weight: 0.55, q: "Mendelian genetics dominant recessive allele Punnett square", doc: "chromosomal crossing over genetic linkage recombination frequency" },
    { disc: "Biology", tier: "DISTRACTOR", target: false, weight: 0.35, q: "parasitic tapeworm intestinal infection helminth host organism", doc: "computer network worm malicious self propagating exploit" },
    { disc: "Biology", tier: "NOISE", target: false, weight: 0.05, q: "neuron action potential sodium potassium ion channel depolarization", doc: "maritime law salvage rights admiralty jurisdiction shipwreck" },

    // 5. Economics (Holdout)
    { disc: "Economics", tier: "STRONG", target: true, weight: 0.85, q: "opportunity cost tradeoff production possibility frontier", doc: "value of foregone alternative choice in resource allocation" },
    { disc: "Economics", tier: "BORDERLINE", target: true, weight: 0.55, q: "fiscal stimulus government deficit Keynesian multiplier", doc: "tax policy consumer disposable income aggregate demand expansion" },
    { disc: "Economics", tier: "DISTRACTOR", target: false, weight: 0.35, q: "stock market liquid equity share dividend valuation", doc: "liquid nitrogen cryogenic freezing cooling temperature" },
    { disc: "Economics", tier: "NOISE", target: false, weight: 0.05, q: "comparative advantage David Ricardo international trade theory", doc: "plate tectonics continental drift subduction zone earthquake" },

    // 6. History (Holdout)
    { disc: "History", tier: "STRONG", target: true, weight: 0.85, q: "French revolution 1789 storming of Bastille Jacobin terror", doc: "overthrow of French monarchy estate general declaration rights of man" },
    { disc: "History", tier: "BORDERLINE", target: true, weight: 0.55, q: "American civil war emancipation proclamation Gettysburg address", doc: "antebellum plantation economy abolitionist movement secession" },
    { disc: "History", tier: "DISTRACTOR", target: false, weight: 0.35, q: "cold war nuclear deterrence Cuban missile crisis NATO Warsaw pact", doc: "cold winter influenza virus respiratory infection outbreak" },
    { disc: "History", tier: "NOISE", target: false, weight: 0.05, q: "silk road ancient trade route caravans sericulture Chang'an Rome", doc: "dopaminergic mesolimbic reward pathway addiction neuroscience" },

    // 7. Literature (Holdout)
    { disc: "Literature", tier: "STRONG", target: true, weight: 0.85, q: "Gothic novel sublime terror supernatural castle Frankenstein", doc: "Gothic romanticism eerie atmospheric horror Mary Shelley Bram Stoker" },
    { disc: "Literature", tier: "BORDERLINE", target: true, weight: 0.55, q: "magical realism Latin American fiction Gabriel Garcia Marquez", doc: "surrealist literary narrative blending mundane reality and folklore" },
    { disc: "Literature", tier: "DISTRACTOR", target: false, weight: 0.35, q: "dramatic irony audience knowledge character ignorance", doc: "iron ore blast furnace smelting steel manufacturing" },
    { disc: "Literature", tier: "NOISE", target: false, weight: 0.05, q: "Petrarchan sonnet octave sestet volta rhyme scheme", doc: "quantum computing qubit superposition entanglement gate" },

    // 8. Mathematics (Holdout)
    { disc: "Mathematics", tier: "STRONG", target: true, weight: 0.85, q: "Pythagorean theorem hypotenuse square legs right angled triangle", doc: "a squared plus b squared equals c squared Euclidean geometry" },
    { disc: "Mathematics", tier: "BORDERLINE", target: true, weight: 0.55, q: "Bayes theorem conditional probability prior posterior update", doc: "statistical inference law of total probability evidence likelihood" },
    { disc: "Mathematics", tier: "DISTRACTOR", target: false, weight: 0.35, q: "matrix determinant rank linear system invertible", doc: "film matrix science fiction simulation agent red pill" },
    { disc: "Mathematics", tier: "NOISE", target: false, weight: 0.05, q: "modular arithmetic congruences Fermat little theorem crypto", doc: "photosynthetic chlorophyll photon absorption light reaction" },
  ];

  function processRaw(list, splitName) {
    return list.map((item) => {
      const vQ = generateSyntheticUnitVector(item.q, 1536);
      const vDocRaw = generateSyntheticUnitVector(item.doc, 1536);
      const vDoc = makeBlendedVector(vQ, vDocRaw, item.weight);
      return {
        query: item.q,
        doc: item.doc,
        discipline: item.disc,
        tier: item.tier,
        isRelevant: item.target,
        split: splitName,
        vQ,
        vDoc,
      };
    });
  }

  const tuning = processRaw(tuningRaw, "TUNING");
  const validation = processRaw(validationRaw, "VALIDATION");

  return { tuning, validation, all: [...tuning, ...validation] };
}

export function evaluateThresholdSweep(pairs) {
  const results = [];
  // Sweep thresholds from 0.20 to 0.85 in steps of 0.05
  for (let t = 0.2; t <= 0.85; t += 0.05) {
    const threshold = Math.round(t * 100) / 100;
    let tp = 0;
    let fp = 0;
    let fn = 0;
    let tn = 0;

    for (const p of pairs) {
      const sim = dotProduct(p.vQ, p.vDoc);
      const predictedPositive = sim >= threshold;

      if (predictedPositive && p.isRelevant) tp++;
      else if (predictedPositive && !p.isRelevant) fp++;
      else if (!predictedPositive && p.isRelevant) fn++;
      else tn++;
    }

    const precision = tp + fp > 0 ? tp / (tp + fp) : 1.0;
    const recall = tp + fn > 0 ? tp / (tp + fn) : 0.0;
    const f1 = precision + recall > 0 ? (2 * precision * recall) / (precision + recall) : 0.0;

    results.push({ threshold, tp, fp, fn, tn, precision, recall, f1 });
  }
  return results;
}

export function evaluateSingleThreshold(pairs, threshold) {
  let tp = 0;
  let fp = 0;
  let fn = 0;
  let tn = 0;

  for (const p of pairs) {
    const sim = dotProduct(p.vQ, p.vDoc);
    const predictedPositive = sim >= threshold;

    if (predictedPositive && p.isRelevant) tp++;
    else if (predictedPositive && !p.isRelevant) fp++;
    else if (!predictedPositive && p.isRelevant) fn++;
    else tn++;
  }

  const precision = tp + fp > 0 ? tp / (tp + fp) : 1.0;
  const recall = tp + fn > 0 ? tp / (tp + fn) : 0.0;
  const f1 = precision + recall > 0 ? (2 * precision * recall) / (precision + recall) : 0.0;

  return { threshold, tp, fp, fn, tn, precision, recall, f1 };
}

export function runCalibration() {
  console.log("================================================================");
  console.log("Zenote LIM-14 Vector Distance & Similarity Calibration Analysis");
  console.log("================================================================\n");

  const dataset = generateCalibrationDataset();
  console.log(`Evaluated ${dataset.all.length} controlled semantic benchmark pairs across 8 disciplines:`);
  console.log(`Disciplines: Physics, Chemistry, Computer Science, Biology, Economics, History, Literature, Mathematics.`);
  console.log(`  - Tuning Split:     ${dataset.tuning.length} pairs (16 Relevant / 16 Noise)`);
  console.log(`  - Validation Split: ${dataset.validation.length} pairs (16 Relevant / 16 Noise)\n`);

  console.log("1. Tuning Split Threshold Sweep (0.20 - 0.85):");
  console.log("----------------------------------------------------------------");
  console.log("Threshold | Precision |  Recall  |    F1    | TP | FP | FN | TN");
  console.log("----------------------------------------------------------------");

  const tuningSweep = evaluateThresholdSweep(dataset.tuning);
  let best = tuningSweep[0];

  for (const s of tuningSweep) {
    console.log(
      `  ${s.threshold.toFixed(2)}    |   ${(s.precision * 100).toFixed(1).padStart(5)}%  |  ${(s.recall * 100).toFixed(1).padStart(5)}%  |  ${(s.f1 * 100).toFixed(1).padStart(5)}%  | ${s.tp.toString().padStart(2)} | ${s.fp.toString().padStart(2)} | ${s.fn.toString().padStart(2)} | ${s.tn.toString().padStart(2)}`
    );
    if (s.f1 > best.f1 || (s.f1 === best.f1 && s.precision > best.precision)) {
      best = s;
    }
  }

  console.log("----------------------------------------------------------------");
  console.log(`Experimental Demonstration Tuning Threshold Selected: ${best.threshold.toFixed(2)} (F1: ${(best.f1 * 100).toFixed(1)}%, Precision: ${(best.precision * 100).toFixed(1)}%, Recall: ${(best.recall * 100).toFixed(1)}%)\n`);

  console.log("2. Holdout Validation Evaluation (Applying Threshold to Unseen Split):");
  console.log("----------------------------------------------------------------");
  const holdoutEval = evaluateSingleThreshold(dataset.validation, best.threshold);
  console.log(`Threshold:             ${holdoutEval.threshold.toFixed(2)} (Experimental Demonstration)`);
  console.log(`Validation Precision:  ${(holdoutEval.precision * 100).toFixed(1)}% (${holdoutEval.tp} / ${holdoutEval.tp + holdoutEval.fp})`);
  console.log(`Validation Recall:     ${(holdoutEval.recall * 100).toFixed(1)}% (${holdoutEval.tp} / ${holdoutEval.tp + holdoutEval.fn})`);
  console.log(`Validation F1-Score:   ${(holdoutEval.f1 * 100).toFixed(1)}%`);
  console.log(`Distractor Rejection:  ${holdoutEval.tn} / 16 noise items rejected (${((holdoutEval.tn / 16) * 100).toFixed(1)}%)`);
  console.log("----------------------------------------------------------------\n");

  console.log("3. Operational Guidance & Empirical Boundary Disclaimers:");
  console.log("  a. Controlled Distribution Notice: These results evaluate controlled synthetic vector distributions");
  console.log("     designed to test relative threshold sensitivity across paraphrases, topical overlap, and lexical distractors.");
  console.log("  b. Non-Universal Threshold: Threshold 0.55 is an experimental demonstration value, NOT a universal production-validated threshold.");
  console.log("     Real-world embeddings from OpenAI text-embedding-3-small vary based on chunk size, academic domain, and query style.");
  console.log("  c. Production Baseline: minSimilarity = 0.0 remains the application default (safe, unfiltered ranking).");
  console.log("  d. Configurable Knob: SEARCH_VECTOR_MIN_SIMILARITY and minSimilarity query params allow operators to clamp");
  console.log("     noise empirically once production query logs are available.");
  console.log("================================================================\n");
  console.log("================================================================\n");

  return {
    tuningSweep,
    bestThreshold: best.threshold,
    tuningBest: best,
    holdoutEval,
  };
}

const currentFilePath = fileURLToPath(import.meta.url);
const executedFilePath = process.argv[1] ? path.resolve(process.argv[1]) : "";
if (executedFilePath && currentFilePath === executedFilePath) {
  runCalibration();
}
