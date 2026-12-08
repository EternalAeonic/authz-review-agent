const express = require('express');
const router = express.Router();

const dynPath = '/dynamic';

router.get('/intro', (req, res) => res.send('intro'));
router.get(dynPath, (req, res) => res.send('dyn'));

module.exports = router;
