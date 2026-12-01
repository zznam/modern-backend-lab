import { InputError } from '../http-validation.js';
import { count, field, section } from './definitions.js';
import type { Calculator } from './types.js';

const lexical = section('Lexical retrieval');
const evaluation = section('Relevance evaluation');
const vector = section('Vector indexing and search');

function positiveDenominator(value: number, message: string) {
  if (value === 0) throw new InputError(message);
  return value;
}

function discountedGain(grades: number[]) {
  return grades.reduce((sum, grade, index) => sum + (2 ** grade - 1) / Math.log2(index + 2), 0);
}

function unitVector(x: number, y: number, z: number) {
  const scale = positiveDenominator(Math.max(Math.abs(x), Math.abs(y), Math.abs(z)), 'Both vectors must have nonzero length.');
  const scaled = [x / scale, y / scale, z / scale];
  const norm = Math.hypot(...scaled);
  return scaled.map(component => component / norm);
}

const grade = (key: string, label: string, initial: number) => count(key, label, 'grade', initial, 0, 5);
const coordinate = (key: string, label: string, initial: number) => field(key, label, 'units', initial, -1e6, 1e6);

export const searchCalculators: Calculator[] = [
  lexical('search-bm25', 'BM25 term contribution', 'Score one query term using corpus rarity, document length and saturated term frequency.', [
    count('documents', 'Reference documents', 'documents', 100_000, 1, 1e9),
    count('documentFrequency', 'Reference documents containing the term', 'documents', 500, 0, 1e9),
    count('frequency', 'Term occurrences in the scored document', 'tokens', 3, 0, 1e6),
    count('length', 'Length of the scored document', 'tokens', 240, 0, 1e6),
    field('meanLength', 'Mean reference document length', 'tokens', 180, 0.001, 1e6),
    field('k1', 'Term saturation (k1)', 'factor', 1.2, 0, 10),
    field('b', 'Length normalization (b)', 'fraction', 0.75, 0, 1),
  ], 'Single-term score', 'score', v => {
    if (v.documentFrequency > v.documents) throw new InputError('Document frequency exceeds the reference corpus.');
    if (v.frequency > v.length) throw new InputError('Term occurrences exceed the scored document length.');
    if (v.frequency === 0) return 0;
    const idf = Math.log1p((v.documents - v.documentFrequency + 0.5) / (v.documentFrequency + 0.5));
    const normalization = 1 - v.b + v.b * v.length / v.meanLength;
    return idf * (v.k1 + 1) * v.frequency / (v.frequency + v.k1 * normalization);
  }, 'Uses positive log1p IDF, the k1 + 1 numerator and one unboosted term. The scored document can be outside the reference corpus.'),

  lexical('search-dirichlet-term', 'Dirichlet-smoothed term probability', 'Estimate how likely a term is under a document language model backed by a collection prior.', [
    count('frequency', 'Term occurrences in the document', 'tokens', 2, 0, 1e7),
    count('length', 'Document length', 'tokens', 100, 0, 1e7),
    field('background', 'Collection term probability', 'fraction', 0.003, 0, 1),
    field('mu', 'Prior mass', 'tokens', 1500, 0.001, 1e6),
  ], 'Smoothed unigram probability', 'probability', v => {
    if (v.frequency > v.length) throw new InputError('Term occurrences exceed the document length.');
    const total = v.length + v.mu;
    // Compute the prior weight first so an absent term retains a representable tiny probability.
    if (v.frequency === 0) return (v.mu / total) * v.background;
    return (v.frequency + v.mu * v.background) / total;
  }, 'The collection contributes mu pseudo-observations. An empty document therefore takes the collection probability.'),

  lexical('search-rrf', 'Reciprocal rank fusion', 'Combine the lexical and vector rank of one document into a hybrid retrieval score.', [
    count('lexicalRank', 'Lexical rank (0 if absent)', 'rank', 2, 0, 1e6),
    count('vectorRank', 'Vector rank (0 if absent)', 'rank', 6, 0, 1e6),
    count('constant', 'Rank constant', 'ranks', 60, 0, 1e4),
  ], 'Fused document score', 'score', v => {
    const reciprocal = (rank: number) => rank === 0 ? 0 : 1 / (v.constant + rank);
    return reciprocal(v.lexicalRank) + reciprocal(v.vectorRank);
  }, 'Lists receive equal weight. Positive ranks start at one. An absent document contributes zero from that list.'),

  lexical('search-heaps-vocabulary', 'Vocabulary growth forecast', 'Project a term dictionary from an observed corpus using a fitted Heaps exponent.', [
    count('observedTokens', 'Observed corpus size', 'tokens', 1e6, 1, 1e12),
    count('observedTypes', 'Distinct observed terms', 'terms', 24_000, 1, 1e10),
    count('targetTokens', 'Projected corpus size', 'tokens', 4e6, 1, 1e12),
    field('exponent', 'Heaps exponent', 'factor', 0.5, 0, 1),
  ], 'Projected vocabulary', 'terms', v => {
    if (v.observedTypes > v.observedTokens) throw new InputError('Distinct terms exceed observed tokens.');
    if (v.targetTokens < v.observedTokens) throw new InputError('The projected corpus must be at least as large as the observed corpus.');
    return v.observedTypes * (v.targetTokens / v.observedTokens) ** v.exponent;
  }, 'Calibrates the power-law coefficient to the observed vocabulary. The corpus grows with the same tokenization and fitted exponent.'),

  lexical('search-shingle-postings', 'Token shingle expansion', 'Count positional postings emitted by all contiguous shingle widths in a configured range.', [
    count('documents', 'Indexed documents', 'documents', 1000, 0, 1e7),
    count('tokens', 'Tokens per document', 'tokens', 80, 0, 1e6),
    count('minimum', 'Minimum shingle width', 'tokens', 2, 1, 64),
    count('maximum', 'Maximum shingle width', 'tokens', 3, 1, 64),
  ], 'Emitted shingle positions', 'postings', v => {
    if (v.minimum > v.maximum) throw new InputError('Minimum shingle width exceeds the maximum.');
    const last = Math.min(v.tokens, v.maximum);
    if (last < v.minimum) return 0;
    const widths = last - v.minimum + 1;
    return v.documents * widths * (2 * (v.tokens + 1) - v.minimum - last) / 2;
  }, 'Each document has the same token count. One posting is emitted per starting position and width, with no padding, deduplication or cross-document shingles.'),

  lexical('search-gamma-gap', 'Gamma-coded posting gap', 'Find the bit length of an Elias gamma code for the gap between consecutive document identifiers.', [
    count('previous', 'Previous document ID', 'ID', 920, 0, 1e9),
    count('current', 'Next document ID', 'ID', 950, 1, 1e9),
  ], 'Encoded gap length', 'bits', v => {
    if (v.current <= v.previous) throw new InputError('The next document ID must exceed the previous one.');
    return 2 * Math.floor(Math.log2(v.current - v.previous)) + 1;
  }, 'The posting list is sorted by strictly increasing integer IDs. Counts the gamma-coded gap alone, before byte alignment.'),

  evaluation('search-fbeta', 'F-beta retrieval score', 'Combine precision and recall from binary judgments with an adjustable recall weight.', [
    count('tp', 'Relevant documents retrieved', 'documents', 80),
    count('fp', 'Nonrelevant documents retrieved', 'documents', 20),
    count('fn', 'Relevant documents missed', 'documents', 40),
    field('beta', 'Recall emphasis (beta)', 'factor', 2, 0.01, 100),
  ], 'F-beta', 'score', v => {
    const weight = v.beta ** 2;
    const hits = (1 + weight) * v.tp;
    return hits / positiveDenominator(hits + weight * v.fn + v.fp, 'F-beta is undefined with no retrieved or relevant documents.');
  }, 'Judgments refer to unique documents for one query. Beta of one weights precision and recall equally.'),

  evaluation('search-ndcg-three', 'Normalized discounted gain at three', 'Compare graded relevance in the first three ranks with an ideal top three from the judged pool.', [
    grade('first', 'Returned grade at rank 1', 2), grade('second', 'Returned grade at rank 2', 3),
    grade('third', 'Returned grade at rank 3', 0), grade('idealFirst', 'Ideal grade at rank 1', 3),
    grade('idealSecond', 'Ideal grade at rank 2', 2), grade('idealThird', 'Ideal grade at rank 3', 1),
  ], 'nDCG@3', 'score', v => {
    const grades = [v.first, v.second, v.third];
    const ideal = [v.idealFirst, v.idealSecond, v.idealThird];
    if (ideal[0] < ideal[1] || ideal[1] < ideal[2]) throw new InputError('Supply ideal grades in descending order.');
    // Every grade above the cutoff must occupy a slot in the ideal list. Ties at the cutoff can extend past rank three.
    const available = [...ideal];
    for (const grade of grades.filter(grade => grade > ideal[2])) {
      const index = available.indexOf(grade);
      if (index < 0) throw new InputError('The ideal ranking must include all returned grades above its cutoff.');
      available.splice(index, 1);
    }
    return discountedGain(grades) / positiveDenominator(discountedGain(ideal), 'nDCG is undefined when ideal gain is zero.');
  }, 'Uses exponential gains (2^grade − 1) and base-two logarithmic rank discounts. Enter zero for an unfilled rank.'),

  evaluation('search-average-precision', 'Average precision from hit ranks', 'Measure one ranked list with up to three retrieved relevant documents, including the cost of missed relevant documents.', [
    count('relevant', 'Total relevant documents in the judged pool', 'documents', 5, 1, 1e6),
    count('rank1', 'Rank of first hit (0 if absent)', 'rank', 1),
    count('rank2', 'Rank of second hit (0 if absent)', 'rank', 4),
    count('rank3', 'Rank of third hit (0 if absent)', 'rank', 10),
  ], 'Average precision', 'score', v => {
    const ranks = [v.rank1, v.rank2, v.rank3];
    const hits = ranks.filter(rank => rank > 0);
    if (hits.length > v.relevant) throw new InputError('Retrieved hits exceed the number of relevant documents.');
    if (hits.some((rank, i) => rank !== ranks[i] || (i > 0 && rank <= hits[i - 1]))) {
      throw new InputError('Hit ranks must increase strictly and precede unused zero fields.');
    }
    return hits.reduce((sum, rank, i) => sum + (i + 1) / rank, 0) / v.relevant;
  }, 'Enter all retrieved hits, in rank order. Each contributes precision at its rank. Unretrieved relevant documents contribute zero to the average.'),

  evaluation('search-mrr-three', 'Mean reciprocal rank at three', 'Summarize queries by the position of the first relevant result in their first three ranks.', [
    count('first', 'Queries with first hit at rank 1', 'queries', 60),
    count('second', 'Queries with first hit at rank 2', 'queries', 20),
    count('third', 'Queries with first hit at rank 3', 'queries', 10),
    count('missed', 'Queries without a hit in the top three', 'queries', 10),
  ], 'MRR@3', 'score', v => (v.first + v.second / 2 + v.third / 3) /
    positiveDenominator(v.first + v.second + v.third + v.missed, 'MRR needs at least one evaluated query.'),
  'Each query belongs to exactly one bucket and receives equal weight. Misses contribute zero.'),

  evaluation('search-kendall-ranks', 'Rank order agreement', 'Measure Kendall’s tau-a between two orderings using their count of inverted result pairs.', [
    count('items', 'Results common to both rankings', 'items', 10, 2, 100_000),
    count('inversions', 'Pairs ranked in opposite order', 'pairs', 8, 0, 5e9),
  ], 'Kendall tau-a', 'coefficient', v => {
    const pairs = v.items * (v.items - 1) / 2;
    if (v.inversions > pairs) throw new InputError('Inversions exceed the number of distinct result pairs.');
    return 1 - 2 * v.inversions / pairs;
  }, 'Both lists rank the same distinct items without ties. Agreement ranges from −1 for reverse order to 1 for identical order.'),

  evaluation('search-judge-kappa', 'Relevance assessor agreement', 'Adjust binary agreement between two relevance assessors for agreement expected from their individual label rates.', [
    count('bothYes', 'Both marked relevant', 'judgments', 60), count('onlyA', 'Only A marked relevant', 'judgments', 10),
    count('onlyB', 'Only B marked relevant', 'judgments', 5), count('bothNo', 'Both marked nonrelevant', 'judgments', 25),
  ], 'Cohen’s kappa', 'coefficient', v => {
    const disagreement = (v.bothYes + v.onlyA) * (v.onlyA + v.bothNo) + (v.bothYes + v.onlyB) * (v.onlyB + v.bothNo);
    return 2 * (v.bothYes * v.bothNo - v.onlyA * v.onlyB) /
      positiveDenominator(disagreement, 'Kappa is undefined without judgments or when both assessors always give the same label.');
  }, 'Each query-document pair is independently labeled by both assessors. Chance agreement uses their observed marginal label frequencies.'),

  vector('search-vector-cosine', 'Embedding direction similarity', 'Compare the orientation of two three-dimensional embeddings with cosine similarity.', [
    coordinate('ax', 'Query x', 1), coordinate('ay', 'Query y', 2), coordinate('az', 'Query z', 0),
    coordinate('bx', 'Document x', 2), coordinate('by', 'Document y', 1), coordinate('bz', 'Document z', 1),
  ], 'Cosine similarity', 'coefficient', v => {
    const query = unitVector(v.ax, v.ay, v.az);
    const document = unitVector(v.bx, v.by, v.bz);
    const dot = query.reduce((sum, component, i) => sum + component * document[i], 0);
    return Math.max(-1, Math.min(1, dot)); // Contain floating-point roundoff at the two mathematical endpoints.
  }, 'Both vectors must be nonzero. Unit normalization removes differences in magnitude.'),

  vector('search-pq-footprint', 'Product quantization footprint', 'Budget packed database codes and the shared float32 codebooks in an equal-subspace product quantizer.', [
    count('vectors', 'Encoded database vectors', 'vectors', 1e6, 0, 1e9),
    count('dimensions', 'Embedding dimensions', 'coordinates', 768, 1, 16_384),
    count('subspaces', 'Equal subspaces', 'subspaces', 48, 1, 512),
    count('bits', 'Bits per subspace code', 'bits', 8, 1, 12),
  ], 'Codebooks and packed codes', 'B', v => {
    if (v.dimensions % v.subspaces !== 0) throw new InputError('Dimensions must divide evenly into the selected subspaces.');
    return 4 * v.dimensions * 2 ** v.bits + v.vectors * Math.ceil(v.subspaces * v.bits / 8);
  }, 'Each subspace has 2^bits centroids stored in float32. Codes round to whole bytes per vector. IDs, source vectors and auxiliary tables are excluded.'),

  vector('search-ivf-scan-bound', 'Balanced IVF probe bound', 'Find the largest candidate scan when a query probes distinct lists of a balanced inverted-file vector index.', [
    count('vectors', 'Database vectors', 'vectors', 1e6, 1, 1e9),
    count('lists', 'Nonempty inverted lists', 'lists', 1024, 1, 1e6),
    count('probes', 'Lists probed by one query', 'lists', 8, 1, 1e6),
  ], 'Maximum vectors scanned', 'vectors', v => {
    if (v.lists > v.vectors) throw new InputError('Nonempty inverted lists cannot outnumber vectors.');
    if (v.probes > v.lists) throw new InputError('Distinct probes cannot exceed the number of inverted lists.');
    return v.probes * Math.floor(v.vectors / v.lists) + Math.min(v.probes, v.vectors % v.lists);
  }, 'Each vector belongs to one list. List lengths differ by at most one. The bound selects the largest probed lists and scans every entry in them.'),

  vector('search-angular-lsh', 'Angular LSH candidate probability', 'Estimate the chance that two vectors share a hash bucket in at least one random-hyperplane table.', [
    field('cosine', 'Cosine similarity of the pair', 'coefficient', 0.8, -1, 1),
    count('bits', 'Independent hyperplane bits per table', 'bits', 12, 1, 128),
    count('tables', 'Independent tables', 'tables', 16, 1, 4096),
  ], 'Candidate inclusion probability', '%', v => {
    const sameBit = Math.acos(-v.cosine) / Math.PI;
    const perTable = sameBit ** v.bits;
    if (perTable < 2 ** -1022) {
      // For a subnormal per-table chance, multiple collisions have negligible probability.
      // Scale before rounding to retain a representable multi-table percentage.
      return Math.exp(v.bits * Math.log(sameBit) + Math.log(100 * v.tables));
    }
    return -100 * Math.expm1(v.tables * Math.log1p(-perTable));
  }, 'Hyperplanes are independent and uniformly oriented. A table matches only when all sign bits agree. Retrieval checks every matching bucket.'),

  vector('search-hnsw-links', 'HNSW neighbor allocation', 'Estimate neighbor-ID storage in an HNSW graph with a geometric level distribution.', [
    count('vectors', 'Indexed vectors', 'vectors', 1e6, 0, 1e9),
    count('neighbors', 'Neighbor parameter M', 'neighbors', 16, 2, 256),
    count('idBytes', 'Storage per neighbor ID', 'B', 4, 1, 8),
  ], 'Expected neighbor array storage', 'B', v => v.vectors * v.idBytes * (2 * v.neighbors + v.neighbors / (v.neighbors - 1)),
  'Every node reserves 2M base slots and M per upper level. The probability of reaching level l is M^(−l). Excludes counts, offsets, vectors and allocator overhead.'),

  vector('search-kmeans-work', 'K-means assignment work', 'Estimate the scalar arithmetic in exhaustive squared-distance assignments while training a vector quantizer.', [
    count('samples', 'Training vectors', 'vectors', 100_000, 1, 1e8),
    count('centroids', 'Centroids tested per vector', 'centroids', 256, 1, 65536),
    count('dimensions', 'Vector dimensions', 'coordinates', 128, 1, 16384),
    count('iterations', 'Full assignment passes', 'passes', 20, 1, 1000),
  ], 'Distance arithmetic', 'GFLOP', v => {
    if (v.centroids > v.samples) throw new InputError('Centroids cannot outnumber training samples in this model.');
    return v.samples * v.centroids * (3 * v.dimensions - 1) * v.iterations / 1e9;
  }, 'Each direct squared Euclidean distance uses D subtractions, D multiplications and D−1 additions. Counts exclude centroid updates and comparisons. One GFLOP is 10^9 operations.'),
];
