import json
import os
import threading
import uuid
from datetime import datetime, timezone
from dataclasses import asdict, is_dataclass
try:
    import boto3
    from boto3.dynamodb.conditions import Key, Attr
    from boto3.dynamodb.types import TypeSerializer
    from botocore.exceptions import ClientError
except ImportError:
    boto3 = None
    Key = None
    Attr = None
    TypeSerializer = None
    ClientError = Exception
from abc import ABC, abstractmethod
from decimal import Decimal
from typing import List, Dict, Any, Optional
from insync_shared.demo_documents import DemoDocument


def _strip_decimals(obj):
    """Recursively convert Decimal → int or float so items are JSON-serializable."""
    if isinstance(obj, Decimal):
        return int(obj) if obj % 1 == 0 else float(obj)
    if isinstance(obj, dict):
        return {k: _strip_decimals(v) for k, v in obj.items()}
    if isinstance(obj, list):
        return [_strip_decimals(i) for i in obj]
    return obj

class DatabaseAdapter(ABC):
    def get_user(self, user_id: str) -> Optional[Dict[str, Any]]: return None
    def search_users(self, query: str, limit: int = 10) -> List[Dict[str, Any]]: return []
    def get_user_by_provider_subject(self, provider: str, issuer: str, subject: str) -> Optional[Dict[str, Any]]: return None
    def upsert_user(self, user: Dict[str, Any]): pass
    def update_user(self, user_id: str, updates: Dict[str, Any]): pass
    def link_user_identity(self, identity: Dict[str, Any]): pass

    @abstractmethod
    def get_workspaces(self, workspace_id: str = None, owner_id: str = None) -> List[Dict[str, Any]]: pass
    @abstractmethod
    def create_workspace(self, ws: Dict[str, Any]): pass
    @abstractmethod
    def update_workspace(self, workspace_id: str, updates: Dict[str, Any]): pass

    @abstractmethod
    def get_folders(self, workspace_id: str = None) -> List[Dict[str, Any]]: pass
    @abstractmethod
    def create_folder(self, folder: Dict[str, Any]): pass
    @abstractmethod
    def update_folder(self, workspace_id: str, folder_id: str, updates: Dict[str, Any]): pass
    @abstractmethod
    def delete_folder(self, workspace_id: str, folder_id: str): pass
    @abstractmethod
    def move_folder_tree(self, source_workspace_id: str, folder_id: str, destination_workspace_id: str, parent_folder_id: str | None): pass

    @abstractmethod
    def get_documents(self, workspace_id: str = None) -> List[Any]: pass
    @abstractmethod
    def get_document_by_id(self, doc_id: str) -> Optional[Any]: pass
    @abstractmethod
    def create_document(self, doc: Any): pass
    @abstractmethod
    def update_document(self, workspace_id: str, doc_id: str, updates: Dict[str, Any]): pass
    @abstractmethod
    def delete_document(self, workspace_id: str, doc_id: str): pass
    @abstractmethod
    def move_document(self, source_workspace_id: str, doc_id: str, destination_workspace_id: str, folder_id: str | None): pass

    @abstractmethod
    def get_comments(self, doc_id: str) -> List[Dict[str, Any]]: pass
    @abstractmethod
    def get_comment(self, doc_id: str, comment_id: str) -> Optional[Dict[str, Any]]: pass
    @abstractmethod
    def add_comment(self, doc_id: str, comment: Dict[str, Any]): pass
    @abstractmethod
    def update_comment(self, doc_id: str, comment_id: str, updates: Dict[str, Any]): pass
    @abstractmethod
    def delete_comment(self, doc_id: str, comment_id: str): pass

    @abstractmethod
    def get_proposals(self, doc_id: str) -> List[Dict[str, Any]]: pass
    @abstractmethod
    def get_proposal(self, doc_id: str, proposal_id: str) -> Optional[Dict[str, Any]]: pass
    @abstractmethod
    def add_proposal(self, doc_id: str, proposal: Dict[str, Any]): pass
    @abstractmethod
    def update_proposal(self, doc_id: str, proposal_id: str, updates: Dict[str, Any]): pass

    @abstractmethod
    def get_audit_logs(self, doc_id: str) -> List[Dict[str, Any]]: pass
    @abstractmethod
    def add_audit_log(self, doc_id: str, event: Dict[str, Any]): pass
    @abstractmethod
    def get_audit_event_by_session(self, doc_id: str, session_id: str) -> Optional[Dict[str, Any]]: pass
    @abstractmethod
    def update_audit_event(self, doc_id: str, event_id: str, updates: Dict[str, Any]): pass
    @abstractmethod
    def delete_audit_event(self, doc_id: str, event_id: str): pass
    @abstractmethod
    def get_audit_logs_by_actor(self, actor_key: str, since_iso: str = "") -> List[Dict[str, Any]]: pass
    @abstractmethod
    def upsert_edit_audit(self, doc_id: str, bucket_id: str, event: Dict[str, Any]) -> Dict[str, Any]: pass

    @abstractmethod
    def record_agent_session(self, doc_id: str, session: Dict[str, Any]): pass
    @abstractmethod
    def get_agent_sessions(self, doc_id: str, since_iso: str) -> List[Dict[str, Any]]: pass
    @abstractmethod
    def delete_agent_session(self, doc_id: str, session_id: str): pass

    @abstractmethod
    def revoke_doclink(self, doc_id: str, cap: str): pass
    @abstractmethod
    def is_doclink_revoked(self, doc_id: str, cap: str) -> bool: pass

    @abstractmethod
    def get_acl(self) -> Dict[str, Dict[str, str]]: pass
    @abstractmethod
    def set_acl(self, node_id: str, actor_id: str, permission: str): pass

    def get_resource_grants(self, resource_type: str, resource_id: str) -> List[Dict[str, Any]]: return []
    def set_resource_grant(self, resource_type: str, resource_id: str, user_id: str, grant: Dict[str, Any]): pass
    def update_resource_grant_role(self, resource_type: str, resource_id: str, user_id: str, role: str): pass
    def remove_resource_grant(self, resource_type: str, resource_id: str, user_id: str): pass
    def get_shared_resources_for_user(self, user_id: str) -> List[Dict[str, Any]]: return []

    def get_collaborators(self, doc_id: str) -> List[Dict[str, Any]]: pass
    def add_collaborator(self, doc_id: str, collaborator: Dict[str, Any]): pass

    def remove_collaborator(self, doc_id: str, user_id: str): pass
    def update_collaborator_role(self, doc_id: str, user_id: str, role: str): pass
    def get_shared_docs_for_user(self, user_id: str) -> List[Dict[str, Any]]: return []

    def record_document_view(self, user_id: str, doc_id: str, workspace_id: str, viewed_at: str): pass
    def get_recent_document_views(self, user_id: str, limit: int = 20) -> List[Dict[str, Any]]: return []

    @abstractmethod
    def get_favorites(self, user_id: str) -> List[Dict[str, Any]]: pass
    @abstractmethod
    def add_favorite(self, user_id: str, resource_type: str, resource_id: str, created_at: str) -> Dict[str, Any]: pass
    @abstractmethod
    def remove_favorite(self, user_id: str, resource_type: str, resource_id: str): pass

    @abstractmethod
    def put_connector_record(self, partition_key: str, sort_key: str, record: Dict[str, Any]): pass
    @abstractmethod
    def get_connector_record(self, partition_key: str, sort_key: str) -> Optional[Dict[str, Any]]: pass
    @abstractmethod
    def find_connector_records(self, record_type: str, filters: Dict[str, Any]) -> List[Dict[str, Any]]: pass

    @abstractmethod
    def get_agents(self, workspace_id: str = None, owner_id: str = None) -> List[Dict[str, Any]]: pass
    @abstractmethod
    def get_agent_by_id(self, agent_id: str) -> Optional[Dict[str, Any]]: pass
    @abstractmethod
    def create_agent(self, agent: Dict[str, Any]): pass
    @abstractmethod
    def update_agent(self, agent_id: str, updates: Dict[str, Any]): pass

    @abstractmethod
    def get_agent_memberships(self, workspace_id: str = None, document_id: str = None) -> List[Dict[str, Any]]: pass
    @abstractmethod
    def create_agent_membership(self, membership: Dict[str, Any]): pass
    @abstractmethod
    def delete_agent_membership(self, membership_id: str): pass

    @abstractmethod
    def create_doc_token(self, token: Dict[str, Any]): pass
    @abstractmethod
    def get_doc_token(self, token_id: str) -> Optional[Dict[str, Any]]: pass
    @abstractmethod
    def get_active_doc_token_for_document(self, doc_id: str, now_iso: str, capability: str | None = None) -> Optional[Dict[str, Any]]: pass
    @abstractmethod
    def get_quick_share_policy(self, doc_id: str) -> Optional[Dict[str, Any]]: pass
    @abstractmethod
    def put_quick_share_policy(self, doc_id: str, policy: Dict[str, Any]): pass


class DynamoDbDatabaseAdapter(DatabaseAdapter):
    """
    AWS DynamoDB single-table implementation using boto3.
    """
    def __init__(self, table_name: str, region_name="us-east-1"):
        if not boto3:
            raise RuntimeError("boto3 not installed")
        if os.environ.get('AWS_ENDPOINT_URL'):
            self.dynamodb = boto3.resource('dynamodb', region_name=region_name, endpoint_url=os.environ.get('AWS_ENDPOINT_URL'))
        else:
            self.dynamodb = boto3.resource('dynamodb', region_name=region_name)
            
        if table_name == "InsyncMetadataTable":
            client = boto3.client("dynamodb", region_name=region_name)
            tables = client.list_tables().get("TableNames", [])
            for t in tables:
                if t.startswith("InsyncDataStack-InsyncMetadataTable"):
                    table_name = t
                    break
                    
        self.table = self.dynamodb.Table(table_name)
        self.table_name = table_name

    def _strip_pk_sk(self, items: List[Dict[str, Any]]) -> List[Dict[str, Any]]:
        result = []
        for item in items:
            item.pop('PK', None)
            item.pop('SK', None)
            result.append(_strip_decimals(item))
        return result

    def _get_items(self, pk: str, sk_prefix: str, *, consistent_read: bool = False) -> List[Dict[str, Any]]:
        query = {
            'KeyConditionExpression': Key('PK').eq(pk) & Key('SK').begins_with(sk_prefix),
            'ConsistentRead': consistent_read,
        }
        items = []
        while True:
            response = self.table.query(**query)
            items.extend(response.get('Items', []))
            cursor = response.get('LastEvaluatedKey')
            if not cursor:
                break
            query['ExclusiveStartKey'] = cursor
        result = []
        for item in items:
            item.pop('PK', None)
            item.pop('SK', None)
            result.append(_strip_decimals(item))
        return result

    def _get_item(self, pk: str, sk: str) -> Optional[Dict[str, Any]]:
        response = self.table.get_item(Key={'PK': pk, 'SK': sk}, ConsistentRead=True)
        item = response.get('Item')
        if not item:
            return None
        item.pop('PK', None)
        item.pop('SK', None)
        return _strip_decimals(item)

    def _put_item(self, pk: str, sk: str, item: Dict[str, Any]):
        item_copy = dict(item)
        item_copy['PK'] = pk
        item_copy['SK'] = sk
        self.table.put_item(Item=item_copy)

    def _update_item(self, pk: str, sk: str, updates: Dict[str, Any]):
        if not updates:
            return
        update_expr = "SET " + ", ".join(f"#{k} = :{k}" for k in updates.keys())
        expr_attr_names = {f"#{k}": k for k in updates.keys()}
        expr_attr_values = {f":{k}": v for k, v in updates.items()}
        self.table.update_item(
            Key={'PK': pk, 'SK': sk},
            UpdateExpression=update_expr,
            ExpressionAttributeNames=expr_attr_names,
            ExpressionAttributeValues=expr_attr_values
        )

    def _delete_item(self, pk: str, sk: str):
        self.table.delete_item(Key={'PK': pk, 'SK': sk})

    @staticmethod
    def _identity_key(provider: str, issuer: str, subject: str) -> str:
        raw = f"{provider}|{issuer}|{subject}"
        return "IDP#" + uuid.uuid5(uuid.NAMESPACE_URL, raw).hex

    def get_user(self, user_id: str) -> Optional[Dict[str, Any]]:
        return self._get_item(f"USER#{user_id}", "METADATA")

    def search_users(self, query: str, limit: int = 10) -> List[Dict[str, Any]]:
        matches = []
        request = {"FilterExpression": Attr("SK").eq("METADATA") & Attr("PK").begins_with("USER#")}
        # A workspace-wide user index is planned with organization membership.
        # Bound the interim scan so a short query cannot traverse the whole
        # single-table database on every picker keystroke.
        for _ in range(4):
            response = self.table.scan(**request)
            for user in response.get("Items", []):
                haystack = f"{user.get('displayName', '')} {user.get('primaryEmail') or user.get('email', '')}".lower()
                if user.get("status", "active") == "active" and query.lower() in haystack:
                    matches.append(user)
                    if len(matches) >= limit:
                        return matches
            if "LastEvaluatedKey" not in response:
                return matches
            request["ExclusiveStartKey"] = response["LastEvaluatedKey"]
        return matches

    def get_user_by_provider_subject(self, provider: str, issuer: str, subject: str) -> Optional[Dict[str, Any]]:
        identity = self._get_item(self._identity_key(provider, issuer, subject), "METADATA")
        if not identity:
            return None
        user = self.get_user(identity.get("userId", ""))
        return {**(user or {}), **identity}

    def upsert_user(self, user: Dict[str, Any]):
        self._put_item(f"USER#{user['userId']}", "METADATA", user)

    def update_user(self, user_id: str, updates: Dict[str, Any]):
        self._update_item(f"USER#{user_id}", "METADATA", updates)

    def link_user_identity(self, identity: Dict[str, Any]):
        self._put_item(self._identity_key(identity["provider"], identity["issuer"], identity["subject"]), "METADATA", identity)

    def get_workspaces(self, workspace_id: str = None, owner_id: str = None) -> List[Dict[str, Any]]:
        if owner_id:
            response = self.table.query(
                IndexName='OwnerIndex',
                KeyConditionExpression=Key('ownerId').eq(owner_id) & Key('SK').eq('METADATA')
            )
            items = response.get('Items', [])
            for item in items:
                item.pop('PK', None)
                item.pop('SK', None)
            return items

        if not workspace_id:
            items = []
            request = {
                "FilterExpression": Attr('PK').begins_with('WORKSPACE#') & Attr('SK').eq('METADATA')
            }
            while True:
                response = self.table.scan(**request)
                items.extend(response.get('Items', []))
                last_key = response.get('LastEvaluatedKey')
                if not last_key:
                    break
                request['ExclusiveStartKey'] = last_key
            for item in items:
                item.pop('PK', None)
                item.pop('SK', None)
            return items
        return self._get_items(f"WORKSPACE#{workspace_id}", "METADATA")

    def get_workspace_by_id(self, workspace_id: str) -> Optional[Dict[str, Any]]:
        return self._get_item(f"WORKSPACE#{workspace_id}", "METADATA")

    def create_workspace(self, ws: Dict[str, Any]):
        self._put_item(f"WORKSPACE#{ws['workspaceId']}", "METADATA", ws)

    def update_workspace(self, workspace_id: str, updates: Dict[str, Any]):
        self._update_item(f"WORKSPACE#{workspace_id}", "METADATA", updates)

    def get_folders(self, workspace_id: str = None) -> List[Dict[str, Any]]:
        if not workspace_id:
            return []
        return self._get_items(f"WORKSPACE#{workspace_id}", "FOLDER#")
        
    def create_folder(self, folder: Dict[str, Any]):
        self._put_item(f"WORKSPACE#{folder['workspaceId']}", f"FOLDER#{folder['folderId']}", folder)
        
    def update_folder(self, workspace_id: str, folder_id: str, updates: Dict[str, Any]):
        self._update_item(f"WORKSPACE#{workspace_id}", f"FOLDER#{folder_id}", updates)
        
    def delete_folder(self, workspace_id: str, folder_id: str):
        self._delete_item(f"WORKSPACE#{workspace_id}", f"FOLDER#{folder_id}")

    def _transact_relocate(self, items: List[tuple[str, str, str, Dict[str, Any]]]):
        if len(items) * 2 > 100:
            raise ValueError("move_too_large")
        serializer = TypeSerializer()
        operations = []
        for source_pk, destination_pk, sk, item in items:
            destination_item = {"PK": destination_pk, "SK": sk, **item}
            operations.extend([
                {
                    "Put": {
                        "TableName": self.table_name,
                        "Item": {key: serializer.serialize(value) for key, value in destination_item.items()},
                        "ConditionExpression": "attribute_not_exists(PK)",
                    }
                },
                {
                    "Delete": {
                        "TableName": self.table_name,
                        "Key": {
                            "PK": serializer.serialize(source_pk),
                            "SK": serializer.serialize(sk),
                        },
                        "ConditionExpression": "attribute_exists(PK)",
                    }
                },
            ])
        self.table.meta.client.transact_write_items(TransactItems=operations)

    def move_folder_tree(self, source_workspace_id: str, folder_id: str, destination_workspace_id: str, parent_folder_id: str | None):
        if source_workspace_id == destination_workspace_id:
            self.update_folder(source_workspace_id, folder_id, {"parentFolderId": parent_folder_id})
            return

        source_folders = self.get_folders_by_workspace(source_workspace_id)
        subtree_ids = {folder_id}
        changed = True
        while changed:
            changed = False
            for folder in source_folders:
                if folder.get("parentFolderId") in subtree_ids and folder.get("folderId") not in subtree_ids:
                    subtree_ids.add(folder["folderId"])
                    changed = True

        relocations: List[tuple[str, str, str, Dict[str, Any]]] = []
        source_pk = f"WORKSPACE#{source_workspace_id}"
        destination_pk = f"WORKSPACE#{destination_workspace_id}"
        for folder in source_folders:
            if folder.get("folderId") not in subtree_ids:
                continue
            moved_folder = {**folder, "workspaceId": destination_workspace_id}
            if folder.get("folderId") == folder_id:
                moved_folder["parentFolderId"] = parent_folder_id
            relocations.append((source_pk, destination_pk, f"FOLDER#{folder['folderId']}", moved_folder))

        for document in self.get_documents(source_workspace_id):
            if document.folder_id not in subtree_ids:
                continue
            moved_document = {
                "workspace_id": destination_workspace_id,
                "document_id": document.document_id,
                "title": document.title,
                "created_at": document.created_at,
                "updated_at": datetime.now(timezone.utc).isoformat(),
                "markdown": document.markdown,
                "folder_id": document.folder_id,
                "is_archived": document.is_archived,
            }
            relocations.append((source_pk, destination_pk, f"DOCUMENT#{document.document_id}", moved_document))

        if not relocations:
            raise ValueError("folder_not_found")
        self._transact_relocate(relocations)

    def get_document_by_id(self, doc_id: str) -> Optional[Any]:
        """O(1) lookup via reverse-index item PK=DOCID#{id} SK=REF → workspace_id.
        Falls back to a scan for legacy documents that predate the reverse index."""
        ref = self._get_item(f"DOCID#{doc_id}", "REF")
        workspace_id = ref.get("workspace_id") if ref else None
        if not workspace_id:
            # Legacy fallback: scan for any WORKSPACE#* / DOCUMENT#{doc_id} item
            response = self.table.scan(
                FilterExpression="SK = :sk",
                ExpressionAttributeValues={":sk": f"DOCUMENT#{doc_id}"},
                ConsistentRead=True,
            )
            items = response.get("Items", [])
            if not items:
                return None
            d = items[0]
            workspace_id = d.get("workspace_id") or d["PK"].replace("WORKSPACE#", "")
            # Back-fill the reverse index so future lookups are O(1)
            self._put_item(f"DOCID#{doc_id}", "REF", {"workspace_id": workspace_id})
            return DemoDocument(
                workspace_id=workspace_id,
                document_id=d.get("document_id", doc_id),
                title=d.get("title"),
                created_at=d.get("created_at"),
                updated_at=d.get("updated_at"),
                markdown=d.get("markdown", ""),
                folder_id=d.get("folder_id"),
                is_archived=d.get("is_archived", False)
            )
        d = self._get_item(f"WORKSPACE#{workspace_id}", f"DOCUMENT#{doc_id}")
        if not d:
            return None
        return DemoDocument(
            workspace_id=d.get('workspace_id', workspace_id),
            document_id=d.get('document_id', doc_id),
            title=d.get('title'),
            created_at=d.get('created_at'),
            updated_at=d.get('updated_at'),
            markdown=d.get('markdown', ''),
            folder_id=d.get('folder_id'),
            is_archived=d.get('is_archived', False)
        )

    def get_documents_by_workspace(self, workspace_id: str) -> List[Any]:
        """Get documents for a specific workspace using its actual PK."""
        return self._get_documents_for_pk(f"WORKSPACE#{workspace_id}")

    def _get_documents_for_pk(self, pk: str) -> List[Any]:
        items = self._get_items(pk, "DOCUMENT#")
        docs = []
        for d in items:
            docs.append(DemoDocument(
                workspace_id=d.get('workspace_id', ''),
                document_id=d.get('document_id'),
                title=d.get('title'),
                created_at=d.get('created_at'),
                updated_at=d.get('updated_at'),
                markdown=d.get('markdown', ''),
                folder_id=d.get('folder_id'),
                is_archived=d.get('is_archived', False)
            ))
        return docs

    def get_folders_by_workspace(self, workspace_id: str) -> List[Dict[str, Any]]:
        """Get folders for a specific workspace using its actual PK."""
        return self._get_items(f"WORKSPACE#{workspace_id}", "FOLDER#")

    def get_folder_by_id(self, folder_id: str, workspace_id: str | None = None) -> Optional[Dict[str, Any]]:
        if workspace_id is not None:
            return self._get_item(f"WORKSPACE#{workspace_id}", f"FOLDER#{folder_id}")

        # A global lookup is still needed when the caller only has the folder ID.
        response = self.table.scan(
            FilterExpression=Attr('SK').begins_with('FOLDER#') & Attr('folderId').eq(folder_id)
        )
        items = response.get('Items', [])
        if items:
            item = items[0]
            item.pop('PK', None)
            item.pop('SK', None)
        return items[0] if items else None

    def get_documents(self, workspace_id: str = None) -> List[Any]:
        if not workspace_id:
            return []
        items = self._get_items(f"WORKSPACE#{workspace_id}", "DOCUMENT#")
        
        docs = []
        for d in items:
            docs.append(DemoDocument(
                workspace_id=d.get('workspace_id', workspace_id),
                document_id=d.get('document_id'),
                title=d.get('title'),
                created_at=d.get('created_at'),
                updated_at=d.get('updated_at'),
                markdown=d.get('markdown', ''),
                folder_id=d.get('folder_id'),
                is_archived=d.get('is_archived', False)
            ))
        return docs
        
    def create_document(self, doc: Any):
        item = {
            'workspace_id': doc.workspace_id,
            'document_id': doc.document_id,
            'title': doc.title,
            'created_at': doc.created_at,
            'updated_at': doc.updated_at,
            'markdown': doc.markdown,
            'folder_id': doc.folder_id,
            'is_archived': getattr(doc, 'is_archived', False)
        }
        self._put_item(f"WORKSPACE#{doc.workspace_id}", f"DOCUMENT#{doc.document_id}", item)
        # Reverse-lookup item so get_document_by_id is O(1) without a GSI
        self._put_item(f"DOCID#{doc.document_id}", "REF", {"workspace_id": doc.workspace_id})
        
    def update_document(self, workspace_id: str, doc_id: str, updates: Dict[str, Any]):
        self._update_item(f"WORKSPACE#{workspace_id}", f"DOCUMENT#{doc_id}", updates)
        
    def delete_document(self, workspace_id: str, doc_id: str):
        self._delete_item(f"WORKSPACE#{workspace_id}", f"DOCUMENT#{doc_id}")
        self._delete_item(f"DOCID#{doc_id}", "REF")

    def move_document(self, source_workspace_id: str, doc_id: str, destination_workspace_id: str, folder_id: str | None):
        if source_workspace_id == destination_workspace_id:
            self.update_document(source_workspace_id, doc_id, {
                "folder_id": folder_id,
                "updated_at": datetime.now(timezone.utc).isoformat(),
            })
            return

        source = self.table.get_item(
            Key={"PK": f"WORKSPACE#{source_workspace_id}", "SK": f"DOCUMENT#{doc_id}"},
            ConsistentRead=True,
        ).get("Item")
        if not source:
            raise ValueError("document_not_found")
        source.pop("PK", None)
        source.pop("SK", None)
        source.update({
            "workspace_id": destination_workspace_id,
            "folder_id": folder_id,
            "updated_at": datetime.now(timezone.utc).isoformat(),
        })
        self._transact_relocate([(
            f"WORKSPACE#{source_workspace_id}",
            f"WORKSPACE#{destination_workspace_id}",
            f"DOCUMENT#{doc_id}",
            source,
        )])
        # Update reverse-lookup to point at the new workspace
        if destination_workspace_id != source_workspace_id:
            self._put_item(f"DOCID#{doc_id}", "REF", {"workspace_id": destination_workspace_id})

    def get_comments(self, doc_id: str) -> List[Dict[str, Any]]:
        return self._get_items(f"DOCUMENT#{doc_id}", "COMMENT#")

    def get_comment(self, doc_id: str, comment_id: str) -> Optional[Dict[str, Any]]:
        return self._get_item(f"DOCUMENT#{doc_id}", f"COMMENT#{comment_id}")

    def add_comment(self, doc_id: str, comment: Dict[str, Any]):
        self._put_item(f"DOCUMENT#{doc_id}", f"COMMENT#{comment['commentId']}", comment)
        
    def update_comment(self, doc_id: str, comment_id: str, updates: Dict[str, Any]):
        self._update_item(f"DOCUMENT#{doc_id}", f"COMMENT#{comment_id}", updates)
        
    def delete_comment(self, doc_id: str, comment_id: str):
        self._delete_item(f"DOCUMENT#{doc_id}", f"COMMENT#{comment_id}")

    def append_reply(self, doc_id: str, comment_id: str, reply: Dict[str, Any]):
        """Append a reply to a comment's thread list in DynamoDB."""
        self.table.update_item(
            Key={'PK': f"DOCUMENT#{doc_id}", 'SK': f"COMMENT#{comment_id}"},
            UpdateExpression="SET #thread = list_append(if_not_exists(#thread, :empty), :reply)",
            ExpressionAttributeNames={"#thread": "thread"},
            ExpressionAttributeValues={":empty": [], ":reply": [reply]}
        )

    def get_proposals(self, doc_id: str) -> List[Dict[str, Any]]:
        return self._get_items(f"DOCUMENT#{doc_id}", "PROPOSAL#")

    def get_proposal(self, doc_id: str, proposal_id: str) -> Optional[Dict[str, Any]]:
        return self._get_item(f"DOCUMENT#{doc_id}", f"PROPOSAL#{proposal_id}")

    def add_proposal(self, doc_id: str, proposal: Dict[str, Any]):
        self._put_item(f"DOCUMENT#{doc_id}", f"PROPOSAL#{proposal['proposalId']}", proposal)
        
    def update_proposal(self, doc_id: str, proposal_id: str, updates: Dict[str, Any]):
        self._update_item(f"DOCUMENT#{doc_id}", f"PROPOSAL#{proposal_id}", updates)

    def get_audit_logs(self, doc_id: str) -> List[Dict[str, Any]]:
        items = self._get_items(f"DOCUMENT#{doc_id}", "AUDIT#")
        items.sort(key=lambda x: x.get('createdAt', ''), reverse=True)
        return items

    def add_audit_log(self, doc_id: str, event: Dict[str, Any]):
        ts = event.get('timestamp') or event.get('createdAt', '')
        eid = event.get('eventId') or event.get('id', str(uuid.uuid4()))
        pk = f"DOCUMENT#{doc_id}"
        sk = f"AUDIT#{ts}#{eid}"
        item = {**event, 'PK': pk, 'SK': sk}
        try:
            self.table.put_item(
                Item=item,
                ConditionExpression='attribute_not_exists(PK)',
            )
        except self.table.meta.client.exceptions.ConditionalCheckFailedException:
            pass

    def get_audit_event_by_session(self, doc_id: str, session_id: str) -> Optional[Dict[str, Any]]:
        if not session_id:
            return None
        direct = self.table.get_item(
            Key={"PK": f"DOCUMENT#{doc_id}", "SK": f"AUDIT#EDIT#{session_id}"},
            ConsistentRead=True,
        ).get("Item")
        if direct:
            direct.pop("PK", None)
            direct.pop("SK", None)
            return direct
        items = self._get_items(f"DOCUMENT#{doc_id}", "AUDIT#")
        return next((i for i in items if i.get('sessionId') == session_id), None)

    def upsert_edit_audit(self, doc_id: str, bucket_id: str, event: Dict[str, Any]) -> Dict[str, Any]:
        values = {key: value for key, value in event.items() if value is not None}
        event_id = values.pop("id")
        created_at = values.pop("createdAt")
        names = {"#id": "id", "#createdAt": "createdAt"}
        names["#bucketVersion"] = "bucketVersion"
        expression_values = {
            ":id": event_id,
            ":createdAt": created_at,
            ":incomingBucketVersion": values.get("bucketVersion", 0),
        }
        assignments = [
            "#id = if_not_exists(#id, :id)",
            "#createdAt = if_not_exists(#createdAt, :createdAt)",
        ]
        for index, (key, value) in enumerate(values.items()):
            name = f"#field{index}"
            placeholder = f":field{index}"
            names[name] = key
            expression_values[placeholder] = value
            assignments.append(f"{name} = {placeholder}")
        key = {"PK": f"DOCUMENT#{doc_id}", "SK": f"AUDIT#EDIT#{bucket_id}"}
        try:
            response = self.table.update_item(
                Key=key,
                UpdateExpression="SET " + ", ".join(assignments),
                ConditionExpression=(
                    "attribute_not_exists(#bucketVersion) OR "
                    "#bucketVersion <= :incomingBucketVersion"
                ),
                ExpressionAttributeNames=names,
                ExpressionAttributeValues=expression_values,
                ReturnValues="ALL_NEW",
            )
        except ClientError as error:
            if error.response.get("Error", {}).get("Code") != "ConditionalCheckFailedException":
                raise
            response = {"Attributes": self.table.get_item(Key=key, ConsistentRead=True).get("Item", {})}
        item = response.get("Attributes", {})
        item.pop("PK", None)
        item.pop("SK", None)
        return _strip_decimals(item)

    def update_audit_event(self, doc_id: str, event_id: str, updates: Dict[str, Any]):
        raise NotImplementedError("audit records are immutable")

    def delete_audit_event(self, doc_id: str, event_id: str):
        raise NotImplementedError("audit records are immutable")

    def get_audit_logs_by_actor(self, actor_key: str, since_iso: str = "") -> list:
        from boto3.dynamodb.conditions import Key as DKey
        kwargs = dict(
            IndexName='ActorAuditIndex',
            KeyConditionExpression=DKey('actorKey').eq(actor_key),
            ScanIndexForward=False,
        )
        if since_iso:
            kwargs['KeyConditionExpression'] &= DKey('timestamp').gte(since_iso)
        resp = self.table.query(**kwargs)
        return self._strip_pk_sk(resp.get('Items', []))

    def record_agent_session(self, doc_id: str, session: Dict[str, Any]):
        self._put_item(
            f"DOCUMENT#{doc_id}",
            f"AGENT_SESSION#{session.get('connectedAt', '')}#{session.get('sessionId', '')}",
            session,
        )

    def get_agent_sessions(self, doc_id: str, since_iso: str) -> List[Dict[str, Any]]:
        items = self._get_items(f"DOCUMENT#{doc_id}", "AGENT_SESSION#")
        items = [i for i in items if i.get("connectedAt", "") >= since_iso]
        items.sort(key=lambda x: x.get("connectedAt", ""), reverse=True)
        return items

    def delete_agent_session(self, doc_id: str, session_id: str):
        # The SK includes connectedAt so we need to find the item first
        items = self._get_items(f"DOCUMENT#{doc_id}", "AGENT_SESSION#")
        for item in items:
            if item.get("sessionId") == session_id:
                sk = f"AGENT_SESSION#{item.get('connectedAt', '')}#{session_id}"
                self._delete_item(f"DOCUMENT#{doc_id}", sk)
                return

    def revoke_doclink(self, doc_id: str, cap: str):
        """Persist a doclink revocation so it survives process restarts."""
        self._put_item(f"DOCUMENT#{doc_id}", f"REVOKED_LINK#{cap}", {
            "docId": doc_id,
            "cap": cap,
            "revokedAt": datetime.now(timezone.utc).isoformat(),
        })

    def is_doclink_revoked(self, doc_id: str, cap: str) -> bool:
        """Check DynamoDB for a persisted revocation record."""
        item = self._get_item(f"DOCUMENT#{doc_id}", f"REVOKED_LINK#{cap}")
        return item is not None

    def get_acl(self) -> Dict[str, Dict[str, str]]:
        return {}
        
    def set_acl(self, node_id: str, actor_id: str, permission: str):
        pass

    @staticmethod
    def _resource_key(resource_type: str, resource_id: str) -> str:
        return f"{resource_type.upper()}#{resource_id}"

    def get_resource_grants(self, resource_type: str, resource_id: str) -> List[Dict[str, Any]]:
        items = self._get_items(
            f"RESOURCE#{self._resource_key(resource_type, resource_id)}", "GRANT#", consistent_read=True,
        )
        items.sort(key=lambda x: x.get('grantedAt', ''))
        return items

    def set_resource_grant(self, resource_type: str, resource_id: str, user_id: str, grant: Dict[str, Any]):
        serializer = TypeSerializer()
        resource_key = self._resource_key(resource_type, resource_id)
        forward_item = {
            "PK": f"RESOURCE#{resource_key}",
            "SK": f"GRANT#{user_id}",
            **grant,
        }
        reverse_item = {
            "PK": f"USER_SHARES#{user_id}",
            "SK": resource_key,
            "resourceType": resource_type,
            "resourceId": resource_id,
            "role": grant.get("role", "viewer"),
            "grantedAt": grant.get("grantedAt", ""),
            "grantedByUserId": grant.get("grantedByUserId"),
        }
        self.table.meta.client.transact_write_items(TransactItems=[
            {"Put": {"TableName": self.table_name, "Item": {k: serializer.serialize(v) for k, v in forward_item.items() if v is not None}}},
            {"Put": {"TableName": self.table_name, "Item": {k: serializer.serialize(v) for k, v in reverse_item.items() if v is not None}}},
        ])

    def update_resource_grant_role(self, resource_type: str, resource_id: str, user_id: str, role: str):
        resource_key = self._resource_key(resource_type, resource_id)
        self._update_item(f"RESOURCE#{resource_key}", f"GRANT#{user_id}", {"role": role})
        self._update_item(f"USER_SHARES#{user_id}", resource_key, {"role": role})

    def remove_resource_grant(self, resource_type: str, resource_id: str, user_id: str):
        serializer = TypeSerializer()
        resource_key = self._resource_key(resource_type, resource_id)
        self.table.meta.client.transact_write_items(TransactItems=[
            {"Delete": {"TableName": self.table_name, "Key": {
                "PK": serializer.serialize(f"RESOURCE#{resource_key}"),
                "SK": serializer.serialize(f"GRANT#{user_id}"),
            }}},
            {"Delete": {"TableName": self.table_name, "Key": {
                "PK": serializer.serialize(f"USER_SHARES#{user_id}"),
                "SK": serializer.serialize(resource_key),
            }}},
        ])

    def get_shared_resources_for_user(self, user_id: str) -> List[Dict[str, Any]]:
        response = self.table.query(
            KeyConditionExpression=Key('PK').eq(f"USER_SHARES#{user_id}")
        )
        return self._strip_pk_sk(response.get('Items', []))

    def get_collaborators(self, doc_id: str) -> List[Dict[str, Any]]:
        items = self._get_items(f"DOCUMENT#{doc_id}", "COLLABORATOR#", consistent_read=True)
        items.sort(key=lambda x: x.get('addedAt', ''))
        return items

    def add_collaborator(self, doc_id: str, collaborator: Dict[str, Any]):
        user_id = collaborator.get('userId', '')
        serializer = TypeSerializer()
        forward_item = {"PK": f"DOCUMENT#{doc_id}", "SK": f"COLLABORATOR#{user_id}", **collaborator}
        reverse_item = {
            "PK": f"USER_COLLABS#{user_id}",
            "SK": f"DOC#{doc_id}",
            "docId": doc_id,
            "role": collaborator.get("role", "viewer"),
            "addedAt": collaborator.get("addedAt", ""),
            "addedByUserId": collaborator.get("addedByUserId"),
        }
        self.table.meta.client.transact_write_items(TransactItems=[
            {"Put": {"TableName": self.table_name, "Item": {k: serializer.serialize(v) for k, v in forward_item.items() if v is not None}}},
            {"Put": {"TableName": self.table_name, "Item": {k: serializer.serialize(v) for k, v in reverse_item.items() if v is not None}}},
        ])

    def remove_collaborator(self, doc_id: str, user_id: str):
        serializer = TypeSerializer()
        self.table.meta.client.transact_write_items(TransactItems=[
            {"Delete": {"TableName": self.table_name, "Key": {
                "PK": serializer.serialize(f"DOCUMENT#{doc_id}"),
                "SK": serializer.serialize(f"COLLABORATOR#{user_id}"),
            }}},
            {"Delete": {"TableName": self.table_name, "Key": {
                "PK": serializer.serialize(f"USER_COLLABS#{user_id}"),
                "SK": serializer.serialize(f"DOC#{doc_id}"),
            }}},
        ])

    def update_collaborator_role(self, doc_id: str, user_id: str, role: str):
        self._update_item(f"DOCUMENT#{doc_id}", f"COLLABORATOR#{user_id}", {"role": role})
        self._update_item(f"USER_COLLABS#{user_id}", f"DOC#{doc_id}", {"role": role})

    def get_shared_docs_for_user(self, user_id: str) -> List[Dict[str, Any]]:
        response = self.table.query(
            KeyConditionExpression=Key('PK').eq(f"USER_COLLABS#{user_id}") & Key('SK').begins_with("DOC#")
        )
        items = response.get('Items', [])
        result = []
        for item in items:
            doc_id = item.get('SK', '').replace('DOC#', '', 1)
            result.append({
                'docId': item.get('docId', doc_id),
                'role': item.get('role', 'viewer'),
                'addedAt': item.get('addedAt', ''),
                'addedByUserId': item.get('addedByUserId'),
            })
        return result

    def record_document_view(self, user_id: str, doc_id: str, workspace_id: str, viewed_at: str):
        self._put_item(f"USER_RECENTS#{user_id}", f"DOC#{doc_id}", {
            "docId": doc_id,
            "workspaceId": workspace_id,
            "lastViewedAt": viewed_at,
        })

    def get_recent_document_views(self, user_id: str, limit: int = 20) -> List[Dict[str, Any]]:
        items = self._get_items(f"USER_RECENTS#{user_id}", "DOC#")
        items.sort(key=lambda item: item.get("lastViewedAt", ""), reverse=True)
        return items[:limit]

    def get_favorites(self, user_id: str) -> List[Dict[str, Any]]:
        items = []
        request = {"KeyConditionExpression": Key("PK").eq(f"USER_FAVORITES#{user_id}")}
        while True:
            response = self.table.query(**request)
            items.extend(response.get("Items", []))
            last_key = response.get("LastEvaluatedKey")
            if not last_key:
                break
            request["ExclusiveStartKey"] = last_key
        return sorted(self._strip_pk_sk(items), key=lambda item: item.get("createdAt", ""), reverse=True)

    def add_favorite(self, user_id: str, resource_type: str, resource_id: str, created_at: str) -> Dict[str, Any]:
        key = {"PK": f"USER_FAVORITES#{user_id}", "SK": f"RESOURCE#{resource_type}#{resource_id}"}
        response = self.table.update_item(
            Key=key,
            UpdateExpression="SET #type = :resource_type, #id = :resource_id, #created = if_not_exists(#created, :created_at)",
            ExpressionAttributeNames={
                "#type": "resourceType",
                "#id": "resourceId",
                "#created": "createdAt",
            },
            ExpressionAttributeValues={
                ":resource_type": resource_type,
                ":resource_id": resource_id,
                ":created_at": created_at,
            },
            ReturnValues="ALL_NEW",
        )
        return _strip_decimals({key: value for key, value in response["Attributes"].items() if key not in {"PK", "SK"}})

    def remove_favorite(self, user_id: str, resource_type: str, resource_id: str):
        self._delete_item(f"USER_FAVORITES#{user_id}", f"RESOURCE#{resource_type}#{resource_id}")

    def put_connector_record(self, partition_key: str, sort_key: str, record: Dict[str, Any]):
        self._put_item(partition_key, sort_key, record)

    def get_connector_record(self, partition_key: str, sort_key: str) -> Optional[Dict[str, Any]]:
        response = self.table.get_item(Key={"PK": partition_key, "SK": sort_key}, ConsistentRead=True)
        item = response.get("Item")
        if item:
            item.pop("PK", None)
            item.pop("SK", None)
        return item

    def find_connector_records(self, record_type: str, filters: Dict[str, Any]) -> List[Dict[str, Any]]:
        expression_names = {"#record_type": "recordType"}
        expression_values = {":record_type": record_type}
        expression = "#record_type = :record_type"
        for index, (key, value) in enumerate(filters.items()):
            name_key = f"#filter_{index}"
            value_key = f":filter_{index}"
            expression_names[name_key] = key
            expression_values[value_key] = value
            expression += f" AND {name_key} = {value_key}"
        request = {
            "FilterExpression": expression,
            "ExpressionAttributeNames": expression_names,
            "ExpressionAttributeValues": expression_values,
        }
        items = []
        while True:
            response = self.table.scan(**request)
            items.extend(response.get("Items", []))
            last_key = response.get("LastEvaluatedKey")
            if not last_key:
                break
            request["ExclusiveStartKey"] = last_key
        for item in items:
            item.pop("PK", None)
            item.pop("SK", None)
        return items

    def get_agents(self, workspace_id: str = None, owner_id: str = None) -> List[Dict[str, Any]]:
        if workspace_id:
            return self._get_items(f"WORKSPACE#{workspace_id}", "AGENT#")
        response = self.table.scan(
            FilterExpression="begins_with(SK, :sk)",
            ExpressionAttributeValues={":sk": "AGENT#"}
        )
        items = response.get('Items', [])
        for item in items:
            item.pop('PK', None)
            item.pop('SK', None)
        if owner_id:
            return [a for a in items if a.get('ownerUserId') == owner_id]
        return items

    def get_agent_by_id(self, agent_id: str) -> Optional[Dict[str, Any]]:
        response = self.table.scan(
            FilterExpression=Attr('SK').eq(f"AGENT#{agent_id}")
        )
        items = response.get('Items', [])
        if items:
            item = items[0]
            item.pop('PK', None)
            item.pop('SK', None)
            return item
        return None

    def create_agent(self, agent: Dict[str, Any]):
        pk = f"WORKSPACE#{agent['workspaceId']}" if agent.get('workspaceId') else "GLOBAL"
        self._put_item(pk, f"AGENT#{agent['agentId']}", agent)

    def update_agent(self, agent_id: str, updates: Dict[str, Any]):
        agent = self.get_agent_by_id(agent_id)
        if agent:
            pk = f"WORKSPACE#{agent['workspaceId']}" if agent.get('workspaceId') else "GLOBAL"
            self._update_item(pk, f"AGENT#{agent_id}", updates)

    def get_agent_memberships(self, workspace_id: str = None, document_id: str = None) -> List[Dict[str, Any]]:
        if document_id:
            return self._get_items(f"DOCUMENT#{document_id}", "AGENT_MEMBERSHIP#")
        if workspace_id:
            return self._get_items(f"WORKSPACE#{workspace_id}", "AGENT_MEMBERSHIP#")
        return []

    def create_agent_membership(self, membership: Dict[str, Any]):
        if membership.get('documentId'):
            self._put_item(f"DOCUMENT#{membership['documentId']}", f"AGENT_MEMBERSHIP#{membership['membershipId']}", membership)
        elif membership.get('workspaceId'):
            self._put_item(f"WORKSPACE#{membership['workspaceId']}", f"AGENT_MEMBERSHIP#{membership['membershipId']}", membership)

    def delete_agent_membership(self, membership_id: str):
        response = self.table.scan(
            FilterExpression=Attr('SK').eq(f"AGENT_MEMBERSHIP#{membership_id}")
        )
        items = response.get('Items', [])
        if items:
            item = items[0]
            self._delete_item(item['PK'], item['SK'])

    def create_doc_token(self, token: Dict[str, Any]):
        self._put_item(f"DOC_TOKEN#{token['tokenId']}", "METADATA", token)

    def get_doc_token(self, token_id: str) -> Optional[Dict[str, Any]]:
        response = self.table.get_item(Key={"PK": f"DOC_TOKEN#{token_id}", "SK": "METADATA"}, ConsistentRead=True)
        item = response.get("Item")
        if item:
            item.pop("PK", None)
            item.pop("SK", None)
        return item

    def get_active_doc_token_for_document(self, doc_id: str, now_iso: str, capability: str | None = None) -> Optional[Dict[str, Any]]:
        # Scan for DOC_TOKEN items matching this documentId that haven't expired.
        # This is a table scan filtered client-side — acceptable for low-volume MVP.
        # A GSI on documentId would be the production fix.
        response = self.table.scan(
            FilterExpression=(
                "begins_with(PK, :prefix) AND documentId = :doc_id AND expiresAt > :now"
                + (" AND capability = :capability" if capability else "")
            ),
            ExpressionAttributeValues={
                ":prefix": "DOC_TOKEN#",
                ":doc_id": doc_id,
                ":now": now_iso,
                **({":capability": capability} if capability else {}),
            }
        )
        items = response.get("Items", [])
        if not items:
            return None
        # Return the one with the latest expiry
        best = max(items, key=lambda x: x.get("expiresAt", ""))
        best.pop("PK", None)
        best.pop("SK", None)
        return best

    def get_quick_share_policy(self, doc_id: str) -> Optional[Dict[str, Any]]:
        item = self._get_item(f"DOCUMENT#{doc_id}", "QUICK_SHARE_POLICY")
        if item:
            item.pop("PK", None)
            item.pop("SK", None)
        return item

    def put_quick_share_policy(self, doc_id: str, policy: Dict[str, Any]):
        self._put_item(f"DOCUMENT#{doc_id}", "QUICK_SHARE_POLICY", policy)


class JsonDatabaseAdapter(DatabaseAdapter):
    def __init__(self, filepath: str = "db.json"):
        self.filepath = filepath
        self._lock = threading.RLock()
        self.data = {
            "users": {},
            "identity_subjects": {},
            "workspaces": [],
            "folders": [],
            "documents": [],
            "comments": {},
            "proposals": {},
            "audit_logs": {},
            "acl": {},
            "collaborators": {},
            "user_collabs": {},
            "resource_grants": {},
            "user_resource_grants": {},
            "favorites": {},
            "connector_records": {},
            "agents": [],
            "agent_memberships": [],
            "doc_tokens": {},
            "quick_share_policies": {},
        }
        self.load()

    @staticmethod
    def _document_to_dict(document: Any) -> Dict[str, Any]:
        if is_dataclass(document):
            return asdict(document)
        if isinstance(document, dict):
            return dict(document)
        return {
            "workspace_id": document.workspace_id,
            "document_id": document.document_id,
            "title": document.title,
            "created_at": document.created_at,
            "updated_at": document.updated_at,
            "markdown": document.markdown,
            "folder_id": getattr(document, "folder_id", None),
            "is_archived": getattr(document, "is_archived", False),
        }

    @staticmethod
    def _document_from_dict(document: Dict[str, Any]) -> DemoDocument:
        return DemoDocument(
            workspace_id=document.get("workspace_id") or document.get("workspaceId", ""),
            document_id=document.get("document_id") or document.get("documentId", ""),
            title=document.get("title", "Untitled Document"),
            created_at=document.get("created_at") or document.get("createdAt", ""),
            updated_at=document.get("updated_at") or document.get("updatedAt", ""),
            markdown=document.get("markdown", ""),
            folder_id=document.get("folder_id") if "folder_id" in document else document.get("folderId"),
            is_archived=bool(document.get("is_archived", document.get("isArchived", False))),
        )

    def load(self):
        with self._lock:
            if os.path.exists(self.filepath):
                try:
                    with open(self.filepath, "r", encoding="utf-8") as file:
                        persisted = json.load(file)
                    for key, default in self.data.items():
                        self.data[key] = persisted.get(key, default)
                    self.data["documents"] = [
                        self._document_from_dict(document)
                        for document in persisted.get("documents", [])
                        if isinstance(document, dict)
                    ]
                except (OSError, ValueError, TypeError):
                    pass

    def save(self):
        with self._lock:
            directory = os.path.dirname(os.path.abspath(self.filepath))
            os.makedirs(directory, exist_ok=True)
            temporary = f"{self.filepath}.{os.getpid()}.{threading.get_ident()}.tmp"
            with open(temporary, "w", encoding="utf-8") as file:
                payload = dict(self.data)
                payload["documents"] = [self._document_to_dict(document) for document in self.data["documents"]]
                json.dump(payload, file, indent=2, sort_keys=True)
            os.replace(temporary, self.filepath)

    @staticmethod
    def _identity_key(provider: str, issuer: str, subject: str) -> str:
        return f"{provider}|{issuer}|{subject}"

    def get_user(self, user_id: str) -> Optional[Dict[str, Any]]:
        return self.data.get("users", {}).get(user_id)

    def search_users(self, query: str, limit: int = 10) -> List[Dict[str, Any]]:
        return [user for user in self.data.get("users", {}).values()
                if user.get("status", "active") == "active"
                and query.lower() in f"{user.get('displayName', '')} {user.get('primaryEmail') or user.get('email', '')}".lower()][:limit]

    def get_user_by_provider_subject(self, provider: str, issuer: str, subject: str) -> Optional[Dict[str, Any]]:
        identity = self.data.get("identity_subjects", {}).get(self._identity_key(provider, issuer, subject))
        if not identity:
            return None
        user = self.get_user(identity.get("userId", ""))
        return {**(user or {}), **identity}

    def upsert_user(self, user: Dict[str, Any]):
        self.data.setdefault("users", {})[user["userId"]] = user
        self.save()

    def update_user(self, user_id: str, updates: Dict[str, Any]):
        user = self.data.setdefault("users", {}).get(user_id)
        if not user:
            return
        user.update(updates)
        self.save()

    def link_user_identity(self, identity: Dict[str, Any]):
        self.data.setdefault("identity_subjects", {})[
            self._identity_key(identity["provider"], identity["issuer"], identity["subject"])
        ] = identity
        self.save()

    def get_workspaces(self, workspace_id: str = None, owner_id: str = None) -> List[Dict[str, Any]]:
        if owner_id:
            return [w for w in self.data["workspaces"] if w.get("ownerId") == owner_id]
        if workspace_id:
            return [w for w in self.data["workspaces"] if w.get("workspaceId") == workspace_id]
        return self.data["workspaces"]

    def get_workspace_by_id(self, workspace_id: str) -> Optional[Dict[str, Any]]:
        return next(
            (workspace for workspace in self.data["workspaces"] if workspace.get("workspaceId") == workspace_id),
            None,
        )
        
    def create_workspace(self, ws: Dict[str, Any]):
        self.data["workspaces"].append(ws)
        self.save()

    def update_workspace(self, workspace_id: str, updates: Dict[str, Any]):
        for w in self.data["workspaces"]:
            if w.get("workspaceId") == workspace_id:
                w.update(updates)
                self.save()
                break

    def get_folders(self, workspace_id: str = None) -> List[Dict[str, Any]]:
        if workspace_id:
            return [f for f in self.data["folders"] if f.get("workspaceId") == workspace_id]
        return self.data["folders"]

    def get_folders_by_workspace(self, workspace_id: str) -> List[Dict[str, Any]]:
        return self.get_folders(workspace_id)

    def get_folder_by_id(self, folder_id: str, workspace_id: str | None = None) -> Optional[Dict[str, Any]]:
        return next(
            (folder for folder in self.get_folders(workspace_id) if folder.get("folderId") == folder_id),
            None,
        )
        
    def create_folder(self, folder: Dict[str, Any]):
        self.data["folders"].append(folder)
        self.save()
        
    def update_folder(self, workspace_id: str, folder_id: str, updates: Dict[str, Any]):
        for folder in self.data["folders"]:
            if folder.get("folderId") == folder_id and folder.get("workspaceId") == workspace_id:
                folder.update(updates)
                self.save()
                break
        
    def delete_folder(self, workspace_id: str, folder_id: str):
        self.data["folders"] = [folder for folder in self.data["folders"] if folder.get("folderId") != folder_id]
        self.save()

    def move_folder_tree(self, source_workspace_id: str, folder_id: str, destination_workspace_id: str, parent_folder_id: str | None):
        subtree_ids = {folder_id}
        changed = True
        while changed:
            changed = False
            for folder in self.data["folders"]:
                if folder.get("workspaceId") == source_workspace_id and folder.get("parentFolderId") in subtree_ids and folder.get("folderId") not in subtree_ids:
                    subtree_ids.add(folder["folderId"])
                    changed = True
        for folder in self.data["folders"]:
            if folder.get("folderId") in subtree_ids:
                folder["workspaceId"] = destination_workspace_id
                if folder.get("folderId") == folder_id:
                    folder["parentFolderId"] = parent_folder_id
        for document in self.data["documents"]:
            if document.workspace_id == source_workspace_id and document.folder_id in subtree_ids:
                document.workspace_id = destination_workspace_id
        self.save()

    def get_documents(self, workspace_id: str = None) -> List[Any]:
        if workspace_id:
            return [d for d in self.data["documents"] if d.workspace_id == workspace_id]
        return self.data["documents"]

    def get_document_by_id(self, doc_id: str) -> Optional[Any]:
        for doc in self.data["documents"]:
            if doc.document_id == doc_id:
                return doc
        return None
        
    def create_document(self, doc: Any):
        self.data["documents"].append(doc)
        self.save()
        
    def update_document(self, workspace_id: str, doc_id: str, updates: Dict[str, Any]):
        document = self.get_document_by_id(doc_id)
        if not document or document.workspace_id != workspace_id:
            return
        for key, value in updates.items():
            setattr(document, key, value)
        self.save()
        
    def delete_document(self, workspace_id: str, doc_id: str):
        self.data["documents"] = [document for document in self.data["documents"] if document.document_id != doc_id]
        self.save()

    def move_document(self, source_workspace_id: str, doc_id: str, destination_workspace_id: str, folder_id: str | None):
        document = self.get_document_by_id(doc_id)
        if not document or document.workspace_id != source_workspace_id:
            raise ValueError("document_not_found")
        document.workspace_id = destination_workspace_id
        document.folder_id = folder_id
        document.updated_at = datetime.now(timezone.utc).isoformat()
        self.save()

    def get_comments(self, doc_id: str) -> List[Dict[str, Any]]:
        return self.data["comments"].get(doc_id, [])

    def get_comment(self, doc_id: str, comment_id: str) -> Optional[Dict[str, Any]]:
        return next(
            (c for c in self.data["comments"].get(doc_id, []) if c["commentId"] == comment_id),
            None,
        )

    def add_comment(self, doc_id: str, comment: Dict[str, Any]):
        if doc_id not in self.data["comments"]:
            self.data["comments"][doc_id] = []
        self.data["comments"][doc_id].append(comment)
        self.save()
        
    def append_reply(self, doc_id: str, comment_id: str, reply: Dict[str, Any]):
        for c in self.data["comments"].get(doc_id, []):
            if c["commentId"] == comment_id:
                c.setdefault("thread", []).append(reply)
                self.save()
                return

    def update_comment(self, doc_id: str, comment_id: str, updates: Dict[str, Any]):
        for c in self.data["comments"].get(doc_id, []):
            if c["commentId"] == comment_id:
                c.update(updates)
                self.save()
                return

    def delete_comment(self, doc_id: str, comment_id: str):
        comments = self.data["comments"].get(doc_id, [])
        self.data["comments"][doc_id] = [c for c in comments if c["commentId"] != comment_id]
        self.save()

    def get_proposals(self, doc_id: str) -> List[Dict[str, Any]]:
        return self.data["proposals"].get(doc_id, [])

    def get_proposal(self, doc_id: str, proposal_id: str) -> Optional[Dict[str, Any]]:
        return next(
            (p for p in self.data["proposals"].get(doc_id, []) if p["proposalId"] == proposal_id),
            None,
        )

    def add_proposal(self, doc_id: str, proposal: Dict[str, Any]):
        if doc_id not in self.data["proposals"]:
            self.data["proposals"][doc_id] = []
        self.data["proposals"][doc_id].append(proposal)
        self.save()
        
    def update_proposal(self, doc_id: str, proposal_id: str, updates: Dict[str, Any]):
        for proposal in self.data["proposals"].get(doc_id, []):
            if proposal.get("proposalId") == proposal_id:
                proposal.update(updates)
                self.save()
                break

    def get_audit_logs(self, doc_id: str) -> List[Dict[str, Any]]:
        return self.data["audit_logs"].get(doc_id, [])

    def add_audit_log(self, doc_id: str, event: Dict[str, Any]):
        if doc_id not in self.data["audit_logs"]:
            self.data["audit_logs"][doc_id] = []
        self.data["audit_logs"][doc_id].insert(0, event)
        self.save()

    def get_audit_event_by_session(self, doc_id: str, session_id: str) -> Optional[Dict[str, Any]]:
        if not session_id:
            return None
        return next((e for e in self.data["audit_logs"].get(doc_id, []) if e.get('sessionId') == session_id), None)

    def get_audit_logs_by_actor(self, actor_key: str, since_iso: str = "") -> List[Dict[str, Any]]:
        results = []
        for logs in self.data["audit_logs"].values():
            for e in logs:
                if e.get("actorKey") == actor_key:
                    if since_iso and e.get("timestamp", "") < since_iso:
                        continue
                    results.append(e)
        results.sort(key=lambda e: e.get("timestamp", ""), reverse=True)
        return results

    def update_audit_event(self, doc_id: str, event_id: str, updates: Dict[str, Any]):
        for event in self.data["audit_logs"].get(doc_id, []):
            if event.get('id') == event_id:
                event.update({k: v for k, v in updates.items() if v is not None})
                self.save()
                break

    def delete_audit_event(self, doc_id: str, event_id: str):
        logs = self.data["audit_logs"].get(doc_id, [])
        self.data["audit_logs"][doc_id] = [e for e in logs if e.get('id') != event_id]
        self.save()

    def upsert_edit_audit(self, doc_id: str, bucket_id: str, event: Dict[str, Any]) -> Dict[str, Any]:
        logs = self.data["audit_logs"].setdefault(doc_id, [])
        existing = next((item for item in logs if item.get("bucketId") == bucket_id), None)
        if existing:
            if existing.get("bucketVersion", 0) > event.get("bucketVersion", 0):
                return existing
            created_at = existing.get("createdAt")
            event_id = existing.get("id")
            existing.update({key: value for key, value in event.items() if value is not None})
            existing["createdAt"] = created_at
            existing["id"] = event_id
            result = existing
        else:
            result = {key: value for key, value in event.items() if value is not None}
            logs.insert(0, result)
        self.save()
        return result

    def record_agent_session(self, doc_id: str, session: Dict[str, Any]):
        sessions = self.data.setdefault("agent_sessions", {}).setdefault(doc_id, [])
        sessions.insert(0, session)
        self.save()

    def get_agent_sessions(self, doc_id: str, since_iso: str) -> List[Dict[str, Any]]:
        sessions = self.data.get("agent_sessions", {}).get(doc_id, [])
        return [s for s in sessions if s.get("connectedAt", "") >= since_iso]

    def delete_agent_session(self, doc_id: str, session_id: str):
        sessions = self.data.get("agent_sessions", {}).get(doc_id, [])
        self.data["agent_sessions"][doc_id] = [s for s in sessions if s.get("sessionId") != session_id]
        self.save()

    def revoke_doclink(self, doc_id: str, cap: str):
        revoked = self.data.setdefault("revoked_doclinks", {}).setdefault(doc_id, [])
        if cap not in revoked:
            revoked.append(cap)
        self.save()

    def is_doclink_revoked(self, doc_id: str, cap: str) -> bool:
        return cap in self.data.get("revoked_doclinks", {}).get(doc_id, [])

    def get_collaborators(self, doc_id: str) -> List[Dict[str, Any]]:
        collabs = self.data.get("collaborators", {}).get(doc_id, {})
        if isinstance(collabs, dict):
            return sorted(collabs.values(), key=lambda c: c.get('addedAt', ''))
        return sorted(collabs, key=lambda c: c.get('addedAt', ''))

    def add_collaborator(self, doc_id: str, collaborator: Dict[str, Any]):
        user_id = collaborator.get('userId', '')
        self.data.setdefault("collaborators", {}).setdefault(doc_id, {})[user_id] = collaborator
        self.data.setdefault("user_collabs", {}).setdefault(user_id, {})[doc_id] = {
            "docId": doc_id,
            "role": collaborator.get("role", "viewer"),
            "addedAt": collaborator.get("addedAt", ""),
            "addedByUserId": collaborator.get("addedByUserId"),
        }
        self.save()

    def remove_collaborator(self, doc_id: str, user_id: str):
        self.data.get("collaborators", {}).get(doc_id, {}).pop(user_id, None)
        self.data.get("user_collabs", {}).get(user_id, {}).pop(doc_id, None)
        self.save()

    def update_collaborator_role(self, doc_id: str, user_id: str, role: str):
        collab = self.data.get("collaborators", {}).get(doc_id, {}).get(user_id)
        if collab:
            collab["role"] = role
        ref = self.data.get("user_collabs", {}).get(user_id, {}).get(doc_id)
        if ref:
            ref["role"] = role
        self.save()

    def get_shared_docs_for_user(self, user_id: str) -> List[Dict[str, Any]]:
        return list(self.data.get("user_collabs", {}).get(user_id, {}).values())

    def record_document_view(self, user_id: str, doc_id: str, workspace_id: str, viewed_at: str):
        self.data.setdefault("recent_views", {}).setdefault(user_id, {})[doc_id] = {
            "docId": doc_id,
            "workspaceId": workspace_id,
            "lastViewedAt": viewed_at,
        }
        self.save()

    def get_recent_document_views(self, user_id: str, limit: int = 20) -> List[Dict[str, Any]]:
        items = list(self.data.get("recent_views", {}).get(user_id, {}).values())
        items.sort(key=lambda item: item.get("lastViewedAt", ""), reverse=True)
        return items[:limit]

    def get_favorites(self, user_id: str) -> List[Dict[str, Any]]:
        with self._lock:
            items = list(self.data.get("favorites", {}).get(user_id, {}).values())
            return sorted((dict(item) for item in items), key=lambda item: item.get("createdAt", ""), reverse=True)

    def add_favorite(self, user_id: str, resource_type: str, resource_id: str, created_at: str) -> Dict[str, Any]:
        with self._lock:
            key = f"{resource_type}:{resource_id}"
            favorites = self.data.setdefault("favorites", {}).setdefault(user_id, {})
            if key not in favorites:
                favorites[key] = {
                    "resourceType": resource_type,
                    "resourceId": resource_id,
                    "createdAt": created_at,
                }
                self.save()
            return dict(favorites[key])

    def remove_favorite(self, user_id: str, resource_type: str, resource_id: str):
        with self._lock:
            favorites = self.data.setdefault("favorites", {}).get(user_id, {})
            if favorites.pop(f"{resource_type}:{resource_id}", None) is not None:
                self.save()

    def get_acl(self) -> Dict[str, Dict[str, str]]:
        return self.data["acl"]

    def set_acl(self, node_id: str, actor_id: str, permission: str):
        self.data.setdefault("acl", {}).setdefault(node_id, {})[actor_id] = permission
        self.save()

    @staticmethod
    def _resource_key(resource_type: str, resource_id: str) -> str:
        return f"{resource_type}:{resource_id}"

    def get_resource_grants(self, resource_type: str, resource_id: str) -> List[Dict[str, Any]]:
        grants = self.data.setdefault("resource_grants", {}).get(self._resource_key(resource_type, resource_id), {})
        if isinstance(grants, dict):
            return sorted(grants.values(), key=lambda grant: grant.get("grantedAt", ""))
        return sorted(grants, key=lambda grant: grant.get("grantedAt", ""))

    def set_resource_grant(self, resource_type: str, resource_id: str, user_id: str, grant: Dict[str, Any]):
        key = self._resource_key(resource_type, resource_id)
        grant = {**grant, "resourceType": resource_type, "resourceId": resource_id, "userId": user_id}
        self.data.setdefault("resource_grants", {}).setdefault(key, {})[user_id] = grant
        self.data.setdefault("user_resource_grants", {}).setdefault(user_id, {})[key] = {
            "resourceType": resource_type,
            "resourceId": resource_id,
            "role": grant.get("role", "viewer"),
            "grantedAt": grant.get("grantedAt", ""),
            "grantedByUserId": grant.get("grantedByUserId"),
        }
        self.save()

    def update_resource_grant_role(self, resource_type: str, resource_id: str, user_id: str, role: str):
        key = self._resource_key(resource_type, resource_id)
        grant = self.data.setdefault("resource_grants", {}).setdefault(key, {}).get(user_id)
        if grant:
            grant["role"] = role
        ref = self.data.setdefault("user_resource_grants", {}).setdefault(user_id, {}).get(key)
        if ref:
            ref["role"] = role
        self.save()

    def remove_resource_grant(self, resource_type: str, resource_id: str, user_id: str):
        key = self._resource_key(resource_type, resource_id)
        self.data.setdefault("resource_grants", {}).setdefault(key, {}).pop(user_id, None)
        self.data.setdefault("user_resource_grants", {}).setdefault(user_id, {}).pop(key, None)
        self.save()

    def get_shared_resources_for_user(self, user_id: str) -> List[Dict[str, Any]]:
        return list(self.data.setdefault("user_resource_grants", {}).get(user_id, {}).values())

    def put_connector_record(self, partition_key: str, sort_key: str, record: Dict[str, Any]):
        key = f"{partition_key}|{sort_key}"
        self.data["connector_records"][key] = {"PK": partition_key, "SK": sort_key, **record}
        self.save()

    def get_connector_record(self, partition_key: str, sort_key: str) -> Optional[Dict[str, Any]]:
        record = self.data["connector_records"].get(f"{partition_key}|{sort_key}")
        if not record:
            return None
        return {key: value for key, value in record.items() if key not in {"PK", "SK"}}

    def find_connector_records(self, record_type: str, filters: Dict[str, Any]) -> List[Dict[str, Any]]:
        matches = []
        for record in self.data["connector_records"].values():
            if record.get("recordType") != record_type:
                continue
            if any(record.get(key) != value for key, value in filters.items()):
                continue
            matches.append({key: value for key, value in record.items() if key not in {"PK", "SK"}})
        return matches

    def get_agents(self, workspace_id: str = None, owner_id: str = None) -> List[Dict[str, Any]]:
        agents = self.data.get("agents", [])
        if workspace_id:
            agents = [a for a in agents if a.get("workspaceId") == workspace_id]
        if owner_id:
            agents = [a for a in agents if a.get("ownerUserId") == owner_id]
        return agents

    def get_agent_by_id(self, agent_id: str) -> Optional[Dict[str, Any]]:
        return next((a for a in self.data.get("agents", []) if a.get("agentId") == agent_id), None)

    def create_agent(self, agent: Dict[str, Any]):
        if "agents" not in self.data:
            self.data["agents"] = []
        self.data["agents"].append(agent)
        self.save()

    def update_agent(self, agent_id: str, updates: Dict[str, Any]):
        for a in self.data.get("agents", []):
            if a.get("agentId") == agent_id:
                a.update(updates)
                self.save()
                break

    def get_agent_memberships(self, workspace_id: str = None, document_id: str = None) -> List[Dict[str, Any]]:
        memberships = self.data.get("agent_memberships", [])
        if document_id:
            return [m for m in memberships if m.get("documentId") == document_id]
        if workspace_id:
            return [m for m in memberships if m.get("workspaceId") == workspace_id]
        return memberships

    def create_agent_membership(self, membership: Dict[str, Any]):
        if "agent_memberships" not in self.data:
            self.data["agent_memberships"] = []
        self.data["agent_memberships"].append(membership)
        self.save()

    def delete_agent_membership(self, membership_id: str):
        if "agent_memberships" in self.data:
            self.data["agent_memberships"] = [m for m in self.data["agent_memberships"] if m.get("membershipId") != membership_id]
            self.save()

    def create_doc_token(self, token: Dict[str, Any]):
        if "doc_tokens" not in self.data:
            self.data["doc_tokens"] = {}
        self.data["doc_tokens"][token["tokenId"]] = token
        self.save()

    def get_doc_token(self, token_id: str) -> Optional[Dict[str, Any]]:
        return self.data.get("doc_tokens", {}).get(token_id)

    def get_active_doc_token_for_document(self, doc_id: str, now_iso: str, capability: str | None = None) -> Optional[Dict[str, Any]]:
        tokens = [
            t for t in self.data.get("doc_tokens", {}).values()
            if t.get("documentId") == doc_id and t.get("expiresAt", "") > now_iso
            and t.get("status", "active") != "revoked"
            and not t.get("revokedAt")
            and (capability is None or t.get("capability") == capability)
        ]
        if not tokens:
            return None
        return max(tokens, key=lambda t: t.get("expiresAt", ""))

    def get_quick_share_policy(self, doc_id: str) -> Optional[Dict[str, Any]]:
        policy = self.data.get("quick_share_policies", {}).get(doc_id)
        return dict(policy) if policy else None

    def put_quick_share_policy(self, doc_id: str, policy: Dict[str, Any]):
        self.data.setdefault("quick_share_policies", {})[doc_id] = policy
        self.save()
