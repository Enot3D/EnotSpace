"""Initialize the local Compose bucket."""

import time

from botocore.exceptions import ClientError, ConnectTimeoutError, EndpointConnectionError

from .core import Config
from .files import ObjectStorage


def main():
    storage = ObjectStorage(Config())
    for attempt in range(25):
        try:
            storage.client.create_bucket(Bucket=storage.bucket)
        except (ConnectTimeoutError, EndpointConnectionError):
            if attempt == 24:
                raise
            time.sleep(2)
            continue
        except ClientError as error:
            if error.response["Error"]["Code"] != "BucketAlreadyOwnedByYou":
                raise
        break
    storage.client.put_bucket_lifecycle_configuration(
        Bucket=storage.bucket,
        LifecycleConfiguration={
            "Rules": [
                {
                    "ID": "quarantine",
                    "Status": "Enabled",
                    "Filter": {"Prefix": "quarantine/"},
                    "Expiration": {"Days": 2},
                }
            ],
        },
    )


if __name__ == "__main__":
    main()
