-- Synthetic phpBB 3.3 dump for tests (not real data). Posts mix the s9e XML of 3.2+ with the
-- older bbcode_uid format, as on a board whose reparser has not finished.
/*!40101 SET NAMES utf8mb4 */;

CREATE TABLE `phpbb_config` (`config_name` varchar(255) NOT NULL DEFAULT '', `config_value` varchar(255) NOT NULL DEFAULT '', `is_dynamic` tinyint(1) unsigned NOT NULL DEFAULT 0, PRIMARY KEY (`config_name`)) ENGINE=InnoDB;
INSERT INTO `phpbb_config` VALUES ('version','3.3.11',0),('sitename','Test &amp; Board',0),('site_desc','A &lt;test&gt; board',0),('require_activation','3',0),('board_announcements_enable','1',0),('avatar_salt','abc',0),('avatar_path','images/avatars/upload',0);

CREATE TABLE `phpbb_config_text` (`config_name` varchar(255) NOT NULL DEFAULT '', `config_value` mediumtext NOT NULL, PRIMARY KEY (`config_name`)) ENGINE=InnoDB;
INSERT INTO `phpbb_config_text` VALUES ('announcement_text','<r><B><s>[b]</s>Hello<e>[/b]</e></B> all</r>'),('announcement_uid','');

CREATE TABLE `phpbb_groups` (`group_id` mediumint(8) unsigned NOT NULL AUTO_INCREMENT, `group_type` tinyint(4) NOT NULL DEFAULT 1, `group_name` varchar(255) NOT NULL DEFAULT '', `group_rank` mediumint(8) unsigned NOT NULL DEFAULT 0, PRIMARY KEY (`group_id`)) ENGINE=InnoDB;
INSERT INTO `phpbb_groups` VALUES (1,3,'GUESTS',0),(2,3,'REGISTERED',0),(4,3,'GLOBAL_MODERATORS',0),(5,3,'ADMINISTRATORS',1),(6,3,'BOTS',0),(7,0,'Beta testers',0);

CREATE TABLE `phpbb_user_group` (`group_id` mediumint(8) unsigned NOT NULL DEFAULT 0, `user_id` int(10) unsigned NOT NULL DEFAULT 0, `group_leader` tinyint(1) unsigned NOT NULL DEFAULT 0, `user_pending` tinyint(1) unsigned NOT NULL DEFAULT 1) ENGINE=InnoDB;
INSERT INTO `phpbb_user_group` VALUES (1,1,0,0),(5,2,0,0),(2,2,0,0),(2,3,0,0),(4,4,0,0),(2,4,0,0),(2,5,0,0),(6,6,0,0),(5,11,0,1),(7,10,0,0),(7,12,0,1);

CREATE TABLE `phpbb_ranks` (`rank_id` mediumint(8) unsigned NOT NULL AUTO_INCREMENT, `rank_title` varchar(255) NOT NULL DEFAULT '', `rank_min` mediumint(8) unsigned NOT NULL DEFAULT 0, `rank_special` tinyint(1) unsigned NOT NULL DEFAULT 0, PRIMARY KEY (`rank_id`)) ENGINE=InnoDB;
INSERT INTO `phpbb_ranks` VALUES (1,'Site Admin',0,1),(2,'Mesh &amp; guru',0,1),(3,'Newbie',0,0);

CREATE TABLE `phpbb_users` (
  `user_id` int(10) unsigned NOT NULL AUTO_INCREMENT,
  `user_type` tinyint(2) NOT NULL DEFAULT 0,
  `group_id` mediumint(8) unsigned NOT NULL DEFAULT 3,
  `username` varchar(255) NOT NULL DEFAULT '',
  `username_clean` varchar(255) NOT NULL DEFAULT '',
  `user_password` varchar(255) NOT NULL DEFAULT '',
  `user_email` varchar(100) NOT NULL DEFAULT '',
  `user_regdate` int(11) unsigned NOT NULL DEFAULT 0,
  `user_lastvisit` int(11) unsigned NOT NULL DEFAULT 0,
  `user_inactive_reason` tinyint(2) NOT NULL DEFAULT 0,
  `user_posts` mediumint(8) unsigned NOT NULL DEFAULT 0,
  `user_lang` varchar(30) NOT NULL DEFAULT '',
  `user_rank` mediumint(8) unsigned NOT NULL DEFAULT 0,
  `user_notify` tinyint(1) unsigned NOT NULL DEFAULT 0,
  `user_sig` mediumtext NOT NULL,
  `user_sig_bbcode_uid` varchar(8) NOT NULL DEFAULT '',
  `user_avatar` varchar(255) NOT NULL DEFAULT '',
  `user_avatar_type` varchar(255) NOT NULL DEFAULT '',
  PRIMARY KEY (`user_id`)
) ENGINE=InnoDB;
INSERT INTO `phpbb_users` VALUES
(1,2,1,'Anonymous','anonymous','','',1200000000,0,0,0,'en',0,0,'','','',''),
(2,3,5,'admin','admin','$2y$04$KSAAc.0nbIEORjFYpsTaeugzG8lQ8JNhzCyGVcje9YyTqhk8apurS','admin@example.org',1200000000,1600000000,0,1,'en',1,0,'','','https://example.com/me.png','avatar.driver.remote'),
(3,0,2,'alice','alice','$2y$04$bCv0VOmBK3lj2fK2I/lm.OCqe3Bhxd/6xI5ylH7q0Zfc5MuGz1U82','alice@example.org',1200000100,1600000000,0,3,'cs',2,1,'Thanks!','','3_1500000000.png','avatar.driver.upload'),
(4,0,4,'bob','bob','$H$9abcdefghpEx2ZA.CnO3aputOB368t/','bob@example.org',1200000200,1600000000,0,1,'en_us',0,0,'','','cats/cat.gif','avatar.driver.local'),
(5,0,2,'spammer','spammer','65596aece8ead4b14c78d52f2b88ec37','spam@spam.example',1500000000,1500000000,0,1,'en',0,0,'<r><URL url=\"http://cheap-nike-outlet.example/\"><s>[url=http://cheap-nike-outlet.example/]</s>Nike outlet<e>[/url]</e></URL></r>','','',''),
(6,2,6,'Googlebot [Bot]','googlebot [bot]','','',1200000000,0,0,0,'en',0,0,'','','',''),
(7,1,2,'neveractive','neveractive','x','inactive@example.org',1250000000,0,1,0,'en',0,0,'','','',''),
(8,1,2,'deactivated','deactivated','$2y$04$KSAAc.0nbIEORjFYpsTaeugzG8lQ8JNhzCyGVcje9YyTqhk8apurS','deact@example.org',4102444800,0,3,0,'en',0,0,'','','',''),
(9,0,2,'bannedguy','bannedguy','$2y$04$KSAAc.0nbIEORjFYpsTaeugzG8lQ8JNhzCyGVcje9YyTqhk8apurS','b@example.org',4102444800,0,0,0,'en',0,0,'','','',''),
(10,0,2,'Jiří &amp; co','jiří &amp; co','$2y$04$KSAAc.0nbIEORjFYpsTaeugzG8lQ8JNhzCyGVcje9YyTqhk8apurS','ALICE@example.org',4102444800,0,0,0,'de',0,0,'','','',''),
(11,0,2,'Alice','alice','$CP$weird','alice2@example.org',4102444800,0,0,0,'en',0,0,'','','',''),
(12,0,2,'lurker','lurker','$2y$04$KSAAc.0nbIEORjFYpsTaeugzG8lQ8JNhzCyGVcje9YyTqhk8apurS','lurker@example.org',1250000000,1250000000,0,0,'en',0,0,'','','','');

CREATE TABLE `phpbb_profile_fields_data` (`user_id` int(10) unsigned NOT NULL DEFAULT 0, `pf_phpbb_location` varchar(255) NOT NULL DEFAULT '', `pf_phpbb_website` varchar(255) NOT NULL DEFAULT '', PRIMARY KEY (`user_id`)) ENGINE=InnoDB;
INSERT INTO `phpbb_profile_fields_data` VALUES (5,'','http://cheap-nike-outlet.example/'),(4,'Brno','');

CREATE TABLE `phpbb_forums` (
  `forum_id` mediumint(8) unsigned NOT NULL AUTO_INCREMENT,
  `parent_id` mediumint(8) unsigned NOT NULL DEFAULT 0,
  `left_id` mediumint(8) unsigned NOT NULL DEFAULT 0,
  `right_id` mediumint(8) unsigned NOT NULL DEFAULT 0,
  `forum_name` varchar(255) NOT NULL DEFAULT '',
  `forum_desc` text NOT NULL,
  `forum_desc_uid` varchar(8) NOT NULL DEFAULT '',
  `forum_link` varchar(255) NOT NULL DEFAULT '',
  `forum_type` tinyint(4) NOT NULL DEFAULT 0,
  `forum_status` tinyint(4) NOT NULL DEFAULT 0,
  PRIMARY KEY (`forum_id`)
) ENGINE=InnoDB;
INSERT INTO `phpbb_forums` VALUES
(1,0,1,14,'General','','','',0,0),
(2,1,2,5,'Support','<t>Ask &amp; answer</t>','','',1,0),
(3,2,3,4,'Meshing','[b:u1]Mesh[/b:u1] questions','u1','',1,0),
(4,1,6,7,'Website','','','https://example.org',2,0),
(5,1,8,9,'Staff','','','',1,0),
(6,1,10,11,'Archive','','','',1,1),
(7,1,12,13,'Announcements','','','',1,0),
(8,0,15,16,'Off topic','','','',1,0),
(9,0,17,18,'Hidden','','','',1,0);

CREATE TABLE `phpbb_acl_options` (`auth_option_id` mediumint(8) unsigned NOT NULL AUTO_INCREMENT, `auth_option` varchar(50) NOT NULL DEFAULT '', `is_global` tinyint(1) unsigned NOT NULL DEFAULT 0, `is_local` tinyint(1) unsigned NOT NULL DEFAULT 0, `founder_only` tinyint(1) unsigned NOT NULL DEFAULT 0, PRIMARY KEY (`auth_option_id`)) ENGINE=InnoDB;
INSERT INTO `phpbb_acl_options` VALUES (10,'f_read',0,1,0),(11,'f_post',0,1,0),(12,'f_reply',0,1,0),(13,'f_list',0,1,0);
CREATE TABLE `phpbb_acl_roles_data` (`role_id` mediumint(8) unsigned NOT NULL DEFAULT 0, `auth_option_id` mediumint(8) unsigned NOT NULL DEFAULT 0, `auth_setting` tinyint(2) NOT NULL DEFAULT 0, PRIMARY KEY (`role_id`,`auth_option_id`)) ENGINE=InnoDB;
INSERT INTO `phpbb_acl_roles_data` VALUES (20,10,1),(20,13,1),(21,10,1),(21,11,1),(21,12,1),(21,13,1);
CREATE TABLE `phpbb_acl_groups` (`group_id` mediumint(8) unsigned NOT NULL DEFAULT 0, `forum_id` mediumint(8) unsigned NOT NULL DEFAULT 0, `auth_option_id` mediumint(8) unsigned NOT NULL DEFAULT 0, `auth_role_id` mediumint(8) unsigned NOT NULL DEFAULT 0, `auth_setting` tinyint(2) NOT NULL DEFAULT 0) ENGINE=InnoDB;
INSERT INTO `phpbb_acl_groups` VALUES
(1,2,0,20,0),(1,3,10,0,1),(1,6,0,20,0),(1,7,0,20,0),(1,8,0,20,0),(1,9,0,20,0),(1,9,10,0,0),
(2,2,0,21,0),(2,3,0,21,0),(2,5,0,21,0),(2,6,0,21,0),(2,7,0,20,0),(2,8,0,21,0),(7,9,0,21,0);
CREATE TABLE `phpbb_acl_users` (`user_id` int(10) unsigned NOT NULL DEFAULT 0, `forum_id` mediumint(8) unsigned NOT NULL DEFAULT 0, `auth_option_id` mediumint(8) unsigned NOT NULL DEFAULT 0, `auth_role_id` mediumint(8) unsigned NOT NULL DEFAULT 0, `auth_setting` tinyint(2) NOT NULL DEFAULT 0) ENGINE=InnoDB;
INSERT INTO `phpbb_acl_users` VALUES (11,9,0,20,0);

CREATE TABLE `phpbb_moderator_cache` (`forum_id` mediumint(8) unsigned NOT NULL DEFAULT 0, `user_id` int(10) unsigned NOT NULL DEFAULT 0, `username` varchar(255) NOT NULL DEFAULT '', `group_id` mediumint(8) unsigned NOT NULL DEFAULT 0, `group_name` varchar(255) NOT NULL DEFAULT '', `display_on_index` tinyint(1) unsigned NOT NULL DEFAULT 1) ENGINE=InnoDB;
INSERT INTO `phpbb_moderator_cache` VALUES (2,3,'alice',0,'',1);

CREATE TABLE `phpbb_topics` (
  `topic_id` int(10) unsigned NOT NULL AUTO_INCREMENT,
  `forum_id` mediumint(8) unsigned NOT NULL DEFAULT 0,
  `topic_visibility` tinyint(3) NOT NULL DEFAULT 0,
  `topic_title` varchar(255) NOT NULL DEFAULT '',
  `topic_poster` int(10) unsigned NOT NULL DEFAULT 0,
  `topic_time` int(11) unsigned NOT NULL DEFAULT 0,
  `topic_views` mediumint(8) unsigned NOT NULL DEFAULT 0,
  `topic_status` tinyint(3) NOT NULL DEFAULT 0,
  `topic_type` tinyint(3) NOT NULL DEFAULT 0,
  `topic_first_post_id` int(10) unsigned NOT NULL DEFAULT 0,
  `topic_first_poster_name` varchar(255) NOT NULL DEFAULT '',
  `topic_moved_id` int(10) unsigned NOT NULL DEFAULT 0,
  `poll_title` varchar(255) NOT NULL DEFAULT '',
  `poll_start` int(11) unsigned NOT NULL DEFAULT 0,
  `poll_length` int(11) unsigned NOT NULL DEFAULT 0,
  `poll_max_options` tinyint(4) NOT NULL DEFAULT 1,
  `poll_vote_change` tinyint(1) unsigned NOT NULL DEFAULT 0,
  PRIMARY KEY (`topic_id`)
) ENGINE=InnoDB;
INSERT INTO `phpbb_topics` VALUES
(10,2,1,'Mesh error in &quot;model&quot;',3,1500000000,42,0,1,100,'alice',0,'<t>Which mesher &amp; why?</t>',1500000000,0,1,1),
(11,3,1,'Old &amp; legacy',3,1400000000,5,1,0,110,'alice',0,'',0,0,1,0),
(12,2,1,'Mesh error in &quot;model&quot;',3,1500000000,0,2,0,100,'alice',10,'',0,0,1,0),
(13,5,1,'Staff talk',3,1500000000,0,0,0,130,'alice',0,'',0,0,1,0),
(14,2,0,'Waiting for approval',5,1500000000,0,0,0,140,'spammer',0,'',0,0,1,0),
(15,7,1,'Rules',2,1500000000,3,0,2,150,'admin',0,'',0,0,1,0);

CREATE TABLE `phpbb_posts` (
  `post_id` int(10) unsigned NOT NULL AUTO_INCREMENT,
  `topic_id` int(10) unsigned NOT NULL DEFAULT 0,
  `forum_id` mediumint(8) unsigned NOT NULL DEFAULT 0,
  `poster_id` int(10) unsigned NOT NULL DEFAULT 0,
  `poster_ip` varchar(40) NOT NULL DEFAULT '',
  `post_time` int(11) unsigned NOT NULL DEFAULT 0,
  `post_visibility` tinyint(3) NOT NULL DEFAULT 0,
  `post_username` varchar(255) NOT NULL DEFAULT '',
  `post_subject` varchar(255) NOT NULL DEFAULT '',
  `post_text` mediumtext NOT NULL,
  `bbcode_uid` varchar(8) NOT NULL DEFAULT '',
  `post_edit_time` int(11) unsigned NOT NULL DEFAULT 0,
  `post_edit_user` int(10) unsigned NOT NULL DEFAULT 0,
  PRIMARY KEY (`post_id`)
) ENGINE=InnoDB;
INSERT INTO `phpbb_posts` VALUES
(100,10,2,3,'10.0.0.2',1500000000,1,'','Mesh error','<r>Hi,<br/>\nI\'ve got a <B><s>[b]</s>mesh<e>[/b]</e></B> error; see <URL url=\"https://doi.org/10.1000/x\"><s>[url=https://doi.org/10.1000/x]</s>this paper<e>[/url]</e></URL> <E>:)</E><br/>\n<ATTACHMENT filename=\"plot.png\" index=\"0\"><s>[attachment=0]</s>plot.png<e>[/attachment]</e></ATTACHMENT></r>','',0,0),
(101,10,2,4,'10.0.0.3',1500000100,1,'','Re: Mesh error','<r><QUOTE author=\"alice\" post_id=\"100\" time=\"1500000000\" user_id=\"3\"><s>[quote=\"alice\" post_id=100 time=1500000000 user_id=3]</s>mesh error<e>[/quote]</e></QUOTE>\nTry this:<br/>\n<CODE><s>[code]</s>x = 1; -- &lt;not&gt; a comment<e>[/code]</e></CODE>\n<LIST><s>[list]</s><LI><s>[*]</s>one</LI><LI><s>[*]</s>two</LI><e>[/list]</e></LIST></r>','',0,0),
(102,10,2,5,'10.0.0.4',1500000200,1,'','Re: Mesh error','<t>Buy cheap <URL url=\"http://cheap-nike-outlet.example/\">http://cheap-nike-outlet.example/</URL> now</t>','',0,0),
(103,10,2,3,'10.0.0.2',1500000300,2,'','Re: Mesh error','<t>deleted by its author</t>','',0,0),
(110,11,3,3,'10.0.0.2',1400000000,1,'','Old &amp; legacy','[b:abc12xyz]Bold[/b:abc12xyz] &amp; text <!-- s:) --><img src=\"{SMILIES_PATH}/icon_e_smile.gif\" alt=\":)\" title=\"Smile\" /><!-- s:) -->\n[quote=&quot;bob&quot;:abc12xyz]old words[/quote:abc12xyz]\nSee <!-- m --><a class=\"postlink\" href=\"http://www.example.com/a?b=1&amp;c=2\">http://www.example.com/a?b=1&amp;c=2</a><!-- m --> or <!-- e --><a href=\"mailto:x@example.org\">x@example.org</a><!-- e -->\n[code:abc12xyz]a&#58;b &#91;b&#93;x&#91;/b&#93;[/code:abc12xyz]\n[list=1:abc12xyz][*:abc12xyz]first[/*:m:abc12xyz][*:abc12xyz]second[/*:m:abc12xyz][/list:o:abc12xyz]','abc12xyz',1400001000,4),
(111,11,3,1,'10.0.0.9',1400000100,1,'Visitor','Re: Old','Thanks &lt;3 <!-- w --><a class=\"postlink\" href=\"http://www.example.net\">www.example.net</a><!-- w -->','',0,0),
(130,13,5,3,'10.0.0.2',1500000000,1,'','Staff talk','<t>secret</t>','',0,0),
(140,14,2,5,'10.0.0.4',1500000000,0,'','Waiting','<t>spam in the queue</t>','',0,0),
(150,15,7,2,'10.0.0.1',1500000000,1,'','Rules','<t>Be nice.</t>','',0,0);

CREATE TABLE `phpbb_topics_watch` (`topic_id` int(10) unsigned NOT NULL DEFAULT 0, `user_id` int(10) unsigned NOT NULL DEFAULT 0, `notify_status` tinyint(1) unsigned NOT NULL DEFAULT 0) ENGINE=InnoDB;
CREATE TABLE `phpbb_poll_options` (`poll_option_id` tinyint(4) NOT NULL DEFAULT 0, `topic_id` int(10) unsigned NOT NULL DEFAULT 0, `poll_option_text` text NOT NULL, `poll_option_total` mediumint(8) unsigned NOT NULL DEFAULT 0) ENGINE=InnoDB;
INSERT INTO `phpbb_poll_options` VALUES (1,10,'<t>Gmsh</t>',2),(2,10,'<t>Netgen &amp; co</t>',1);
CREATE TABLE `phpbb_poll_votes` (`topic_id` int(10) unsigned NOT NULL DEFAULT 0, `poll_option_id` tinyint(4) NOT NULL DEFAULT 0, `vote_user_id` int(10) unsigned NOT NULL DEFAULT 0, `vote_user_ip` varchar(40) NOT NULL DEFAULT '') ENGINE=InnoDB;
INSERT INTO `phpbb_poll_votes` VALUES (10,1,3,'10.0.0.2'),(10,2,4,'10.0.0.3'),(10,1,1,'10.0.0.9');

CREATE TABLE `phpbb_privmsgs` (`msg_id` int(10) unsigned NOT NULL AUTO_INCREMENT, `root_level` int(10) unsigned NOT NULL DEFAULT 0, `author_id` int(10) unsigned NOT NULL DEFAULT 0, `message_time` int(11) unsigned NOT NULL DEFAULT 0, `message_subject` varchar(255) NOT NULL DEFAULT '', `message_text` mediumtext NOT NULL, `bbcode_uid` varchar(8) NOT NULL DEFAULT '', `to_address` text NOT NULL, `bcc_address` text NOT NULL, PRIMARY KEY (`msg_id`)) ENGINE=InnoDB;
INSERT INTO `phpbb_privmsgs` VALUES
(7,0,3,1500001000,'Hello &amp; welcome','<r><B><s>[b]</s>Hi<e>[/b]</e></B> bob</r>','','u_4',''),
(8,7,4,1500002000,'Re: Hello &amp; welcome','<t>Thanks!</t>','','u_3',''),
(9,0,12,1500003000,'Buy','<t>cheap stuff</t>','','u_3','');
CREATE TABLE `phpbb_privmsgs_to` (`msg_id` int(10) unsigned NOT NULL DEFAULT 0, `user_id` int(10) unsigned NOT NULL DEFAULT 0, `author_id` int(10) unsigned NOT NULL DEFAULT 0, `pm_deleted` tinyint(1) unsigned NOT NULL DEFAULT 0, `pm_new` tinyint(1) unsigned NOT NULL DEFAULT 1, `pm_unread` tinyint(1) unsigned NOT NULL DEFAULT 1, `folder_id` int(11) NOT NULL DEFAULT 0) ENGINE=InnoDB;
INSERT INTO `phpbb_privmsgs_to` VALUES (7,4,3,0,0,0,0),(7,3,3,0,0,0,-1),(8,3,4,0,1,1,0),(8,4,4,1,0,0,-1),(9,3,12,1,0,0,0),(9,12,12,0,0,0,-1);

INSERT INTO `phpbb_topics_watch` VALUES (10,3,0),(10,4,0),(13,3,0);
CREATE TABLE `phpbb_forums_watch` (`forum_id` mediumint(8) unsigned NOT NULL DEFAULT 0, `user_id` int(10) unsigned NOT NULL DEFAULT 0, `notify_status` tinyint(1) unsigned NOT NULL DEFAULT 0) ENGINE=InnoDB;
INSERT INTO `phpbb_forums_watch` VALUES (2,3,0);

CREATE TABLE `phpbb_banlist` (`ban_id` int(10) unsigned NOT NULL AUTO_INCREMENT, `ban_userid` int(10) unsigned NOT NULL DEFAULT 0, `ban_ip` varchar(40) NOT NULL DEFAULT '', `ban_email` varchar(100) NOT NULL DEFAULT '', `ban_start` int(11) unsigned NOT NULL DEFAULT 0, `ban_end` int(11) unsigned NOT NULL DEFAULT 0, `ban_exclude` tinyint(1) unsigned NOT NULL DEFAULT 0, `ban_reason` varchar(255) NOT NULL DEFAULT '', `ban_give_reason` varchar(255) NOT NULL DEFAULT '', PRIMARY KEY (`ban_id`)) ENGINE=InnoDB;
INSERT INTO `phpbb_banlist` VALUES
(1,9,'','',1300000000,0,0,'Troll &amp; worse',''),
(2,0,'','*@spam.example',1300000000,0,0,'',''),
(3,0,'10.0.0.*','',1300000000,0,0,'',''),
(4,0,'1.2.3.4','',1300000000,1300000001,0,'',''),
(5,0,'','vip@example.org',1300000000,0,1,'',''),
(6,0,'','a*b@x.com',1300000000,0,0,'','');

CREATE TABLE `phpbb_reports_reasons` (`reason_id` smallint(4) unsigned NOT NULL AUTO_INCREMENT, `reason_title` varchar(255) NOT NULL DEFAULT '', `reason_description` mediumtext NOT NULL, `reason_order` smallint(4) unsigned NOT NULL DEFAULT 0, PRIMARY KEY (`reason_id`)) ENGINE=InnoDB;
INSERT INTO `phpbb_reports_reasons` VALUES (1,'warez','',1),(2,'spam','',2),(4,'other','',4);
CREATE TABLE `phpbb_reports` (`report_id` int(10) unsigned NOT NULL AUTO_INCREMENT, `reason_id` smallint(4) unsigned NOT NULL DEFAULT 0, `post_id` int(10) unsigned NOT NULL DEFAULT 0, `user_id` int(10) unsigned NOT NULL DEFAULT 0, `user_notify` tinyint(1) unsigned NOT NULL DEFAULT 0, `report_closed` tinyint(1) unsigned NOT NULL DEFAULT 0, `report_time` int(11) unsigned NOT NULL DEFAULT 0, `report_text` mediumtext NOT NULL, `pm_id` int(10) unsigned NOT NULL DEFAULT 0, PRIMARY KEY (`report_id`)) ENGINE=InnoDB;
INSERT INTO `phpbb_reports` VALUES
(1,2,102,3,0,1,1500000500,'spam link',0),
(2,4,101,5,0,0,1500000600,'great post, visit [url=http://casino.example/]my site[/url]',0),
(3,4,0,3,0,0,1500000700,'pm abuse',7);

CREATE TABLE `phpbb_attachments` (`attach_id` int(10) unsigned NOT NULL AUTO_INCREMENT, `post_msg_id` int(10) unsigned NOT NULL DEFAULT 0, `topic_id` int(10) unsigned NOT NULL DEFAULT 0, `in_message` tinyint(1) unsigned NOT NULL DEFAULT 0, `poster_id` int(10) unsigned NOT NULL DEFAULT 0, `is_orphan` tinyint(1) unsigned NOT NULL DEFAULT 1, `physical_filename` varchar(255) NOT NULL DEFAULT '', `real_filename` varchar(255) NOT NULL DEFAULT '', `download_count` mediumint(8) unsigned NOT NULL DEFAULT 0, `extension` varchar(100) NOT NULL DEFAULT '', `mimetype` varchar(100) NOT NULL DEFAULT '', `filesize` int(20) unsigned NOT NULL DEFAULT 0, `filetime` int(11) unsigned NOT NULL DEFAULT 0, PRIMARY KEY (`attach_id`)) ENGINE=InnoDB;
INSERT INTO `phpbb_attachments` VALUES
(1,100,10,0,3,0,'3_aaaa','plot.png',7,'png','image/png',70,1500000000),
(2,0,0,0,3,1,'3_bbbb','orphan.png',0,'png','image/png',70,1500000000),
(3,130,13,0,3,0,'3_cccc','secret.png',0,'png','image/png',70,1500000000),
(4,101,10,0,4,0,'4_dddd','missing.png',0,'png','image/png',70,1500000100),
(5,101,10,0,4,0,'4_eeee','tool.exe',0,'exe','application/octet-stream',4,1500000100),
(6,0,0,1,3,0,'3_ffff','pm.png',0,'png','image/png',70,1500000000);
