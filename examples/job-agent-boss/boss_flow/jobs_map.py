from __future__ import annotations

from typing import Any

from .models import JobCard


def map_job(item: dict[str, Any]) -> JobCard:
    city = item.get("cityName") or ""
    area_bits = [x for x in [item.get("areaDistrict"), item.get("businessDistrict")] if x]
    link = None
    enc = item.get("encryptJobId")
    if enc:
        link = f"https://www.zhipin.com/job_detail/{enc}.html"
    return JobCard(
        job_name=item.get("jobName"),
        salary=item.get("salaryDesc"),
        company=item.get("brandName"),
        city=city,
        area="·".join(area_bits) if area_bits else None,
        boss_name=item.get("bossName"),
        boss_title=item.get("bossTitle"),
        link=link,
        encrypt_job_id=enc,
        encrypt_boss_id=item.get("encryptBossId"),
        security_id=item.get("securityId"),
        raw=item,
    )
