import unittest

from boss_flow.llm_hooks import AlwaysAcceptMatcher, PlaceholderDrafter
from boss_flow.jobs_map import map_job


class HookTests(unittest.TestCase):
    def test_placeholder_drafter(self):
        d = PlaceholderDrafter().draft({"jobName": "Java"})
        self.assertEqual(d.source, "placeholder")
        self.assertIn("Java", d.text)
        self.assertIn("未真正发送", d.text)

    def test_matcher(self):
        m = AlwaysAcceptMatcher().decide({"jobName": "x"})
        self.assertTrue(m.accept)

    def test_map_job(self):
        card = map_job(
            {
                "jobName": "后端",
                "salaryDesc": "20-30K",
                "brandName": "示例公司",
                "cityName": "北京",
                "areaDistrict": "海淀",
                "bossName": "张女士",
                "bossTitle": "HR",
                "encryptJobId": "abc123",
            }
        )
        self.assertEqual(card.company, "示例公司")
        self.assertTrue(card.link.endswith("/job_detail/abc123.html"))
        pub = card.to_public_dict()
        self.assertNotIn("raw", pub)


if __name__ == "__main__":
    unittest.main()
