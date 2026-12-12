import importlib
import os
import unittest
from unittest.mock import patch

import config as config_module


class ConfigTest(unittest.TestCase):
    def test_bool_defaults_are_actual_bools(self):
        """回归：_get 曾把字符串 'false' 直接返回，导致布尔开关失效。"""
        with patch.dict(os.environ, {}, clear=True):
            cfg = config_module.Config.from_env()
        self.assertIs(cfg.rvc.enabled, False)
        self.assertIs(cfg.warmup, True)

    def test_bool_env_override(self):
        with patch.dict(os.environ, {"RVC_ENABLED": "true", "WARMUP_ENABLED": "false"}, clear=True):
            cfg = config_module.Config.from_env()
        self.assertIs(cfg.rvc.enabled, True)
        self.assertIs(cfg.warmup, False)

    def test_vad_threshold_default(self):
        with patch.dict(os.environ, {}, clear=True):
            cfg = config_module.Config.from_env()
        self.assertEqual(cfg.vad.threshold, 0.3)


if __name__ == "__main__":
    unittest.main()
