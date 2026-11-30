"""Initialize the local Compose bucket."""

from botocore.exceptions import ClientError

from .core import Config
from .files import ObjectStorage


def main():
    storage = ObjectStorage(Config())
    try:
        storage.client.create_bucket(Bucket=storage.bucket)
    except ClientError as error:
        if error.response["Error"]["Code"] not in {"BucketAlreadyOwnedByYou", "BucketAlreadyExists"}:
            raise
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
